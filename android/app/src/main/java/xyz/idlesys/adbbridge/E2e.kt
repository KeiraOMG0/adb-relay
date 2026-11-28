package xyz.idlesys.adbbridge

import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * End-to-end encryption between the phone and the PC client (the relay only sees ciphertext).
 * Byte-for-byte mirror of pc-client/e2e.js - see the protocol description there. Keep them in sync;
 * E2eTest checks this file against vectors produced by the Node implementation.
 */
object E2e {
    const val VERSION: Byte = 1
    const val HELLO_LEN = 66
    val CONFIRM = "adb-relay-ok".toByteArray()

    private val params: ECParameterSpec by lazy {
        val g = KeyPairGenerator.getInstance("EC")
        g.initialize(ECGenParameterSpec("secp256r1"))
        (g.generateKeyPair().public as ECPublicKey).params
    }

    private fun b64(b: ByteArray): String = Base64.getEncoder().encodeToString(b)
    private fun unb64(s: String): ByteArray = Base64.getDecoder().decode(s.trim())

    private fun pad32(x: BigInteger): ByteArray {
        val b = x.toByteArray()
        return when {
            b.size == 32 -> b
            b.size > 32 -> b.copyOfRange(b.size - 32, b.size)
            else -> ByteArray(32 - b.size) + b
        }
    }

    private fun rawPublic(k: ECPublicKey): ByteArray = byteArrayOf(4) + pad32(k.w.affineX) + pad32(k.w.affineY)

    private fun publicKey(raw: ByteArray): ECPublicKey {
        require(raw.size == 65 && raw[0] == 4.toByte()) { "bad public key" }
        val x = BigInteger(1, raw.copyOfRange(1, 33))
        val y = BigInteger(1, raw.copyOfRange(33, 65))
        // Reject points that are not on P-256 (invalid-curve attacks); KeyFactory doesn't check this.
        val m = (params.curve.field as java.security.spec.ECFieldFp).p
        require(x < m && y < m) { "bad public key" }
        require(y.pow(2).mod(m) == (x.pow(3) + params.curve.a.multiply(x) + params.curve.b).mod(m)) { "point not on curve" }
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), params)) as ECPublicKey
    }

    private fun privateKey(raw: ByteArray): ECPrivateKey =
        KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1, raw), params)) as ECPrivateKey

    /** Public key = d*G. Computed by ECDH against the generator is not possible, so derive via scalar mult. */
    private fun publicOf(raw: ByteArray): ByteArray {
        val d = BigInteger(1, raw)
        val g = params.generator
        return byteArrayOf(4) + mul(g, d).let { pad32(it.affineX) + pad32(it.affineY) }
    }

    // Minimal affine P-256 arithmetic, only used to recompute a static public key from its private key.
    private fun add(p: ECPoint, q: ECPoint): ECPoint {
        if (p == ECPoint.POINT_INFINITY) return q
        if (q == ECPoint.POINT_INFINITY) return p
        val m = (params.curve.field as java.security.spec.ECFieldFp).p
        val a = params.curve.a
        val l = if (p.affineX == q.affineX) {
            if ((p.affineY + q.affineY).mod(m) == BigInteger.ZERO) return ECPoint.POINT_INFINITY
            (p.affineX.pow(2).multiply(BigInteger.valueOf(3)) + a).multiply(p.affineY.shiftLeft(1).modInverse(m)).mod(m)
        } else {
            (q.affineY - p.affineY).multiply((q.affineX - p.affineX).modInverse(m)).mod(m)
        }
        val x = (l.pow(2) - p.affineX - q.affineX).mod(m)
        val y = (l.multiply(p.affineX - x) - p.affineY).mod(m)
        return ECPoint(x, y)
    }

    private fun mul(p: ECPoint, k: BigInteger): ECPoint {
        var r = ECPoint.POINT_INFINITY
        for (i in k.bitLength() - 1 downTo 0) {
            r = add(r, r)
            if (k.testBit(i)) r = add(r, p)
        }
        return r
    }

    class StaticKey(val privB64: String, val pubB64: String)

    fun generateStatic(): StaticKey {
        val g = KeyPairGenerator.getInstance("EC")
        g.initialize(ECGenParameterSpec("secp256r1"))
        val kp = g.generateKeyPair()
        return StaticKey(b64(pad32((kp.private as ECPrivateKey).s)), b64(rawPublic(kp.public as ECPublicKey)))
    }

    fun publicFromPrivate(privB64: String): String = b64(publicOf(unb64(privB64)))

    fun validPublic(pubB64: String): Boolean = try {
        publicKey(unb64(pubB64)); true
    } catch (_: Exception) {
        false
    }

    fun safetyCode(pcPubB64: String, phonePubB64: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        md.update("adb-relay-safety-v1".toByteArray())
        md.update(unb64(pcPubB64))
        md.update(unb64(phonePubB64))
        val n = BigInteger(1, md.digest().copyOfRange(0, 8)).mod(BigInteger.valueOf(10_000_000_000L))
        val s = n.toString().padStart(10, '0')
        return s.substring(0, 5) + " " + s.substring(5)
    }

    private fun dh(priv: ByteArray, pub: ByteArray): ByteArray {
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(privateKey(priv))
        ka.doPhase(publicKey(pub), true)
        return ka.generateSecret()
    }

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)

    private fun hkdf(ikm: ByteArray, salt: ByteArray, info: ByteArray, len: Int): ByteArray {
        val prk = hmac(salt, ikm)
        var t = ByteArray(0)
        val out = java.io.ByteArrayOutputStream()
        var i = 1
        while (out.size() < len) {
            t = hmac(prk, t + info + byteArrayOf(i.toByte()))
            out.write(t)
            i++
        }
        return out.toByteArray().copyOf(len)
    }

    /** Per-direction AES-256-GCM with counter nonces. Not thread-safe: one sender thread, one receiver thread. */
    class Session(private val sendKey: ByteArray, private val recvKey: ByteArray) {
        private var sn = 0L
        private var rn = 0L

        private fun nonce(n: Long) = ByteBuffer.allocate(12).putInt(0).putLong(n).array()

        @Synchronized
        fun encrypt(plain: ByteArray, off: Int = 0, len: Int = plain.size): ByteArray {
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(sendKey, "AES"), GCMParameterSpec(128, nonce(sn++)))
            return c.doFinal(plain, off, len)
        }

        /** Throws on tampering, replay, reordering or a wrong key. */
        fun decrypt(frame: ByteArray): ByteArray {
            require(frame.size >= 16) { "e2e: short frame" }
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, SecretKeySpec(recvKey, "AES"), GCMParameterSpec(128, nonce(rn++)))
            return c.doFinal(frame)
        }
    }

    /** Phone side of the handshake. [ephemeralPriv] is only for tests. */
    class PhoneHandshake(staticPrivB64: String, peerStaticPubB64: String, ephemeralPriv: ByteArray? = null) {
        private val sPriv = unb64(staticPrivB64)
        private val sPub = publicOf(sPriv)
        private val peerS = unb64(peerStaticPubB64).also { publicKey(it) }
        private val ePriv: ByteArray
        private val ePub: ByteArray

        init {
            if (ephemeralPriv != null) {
                ePriv = ephemeralPriv
                ePub = publicOf(ephemeralPriv)
            } else {
                val k = generateStatic()
                ePriv = unb64(k.privB64)
                ePub = unb64(k.pubB64)
            }
        }

        val hello: ByteArray = byteArrayOf(VERSION) + ePub

        fun finish(peerHello: ByteArray): Session {
            require(peerHello.size == HELLO_LEN && peerHello[0] == VERSION) { "e2e: bad hello (PC client too old?)" }
            val peerE = peerHello.copyOfRange(1, HELLO_LEN)
            val ikm = dh(ePriv, peerE) + dh(ePriv, peerS) + dh(sPriv, peerE)
            val md = MessageDigest.getInstance("SHA-256")
            md.update("adb-relay-e2e-v1".toByteArray())
            md.update(peerS); md.update(sPub); md.update(peerE); md.update(ePub)
            val okm = hkdf(ikm, md.digest(), "adb-relay e2e keys".toByteArray(), 64)
            return Session(sendKey = okm.copyOfRange(32, 64), recvKey = okm.copyOfRange(0, 32))
        }
    }
}

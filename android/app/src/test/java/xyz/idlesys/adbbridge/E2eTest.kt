package xyz.idlesys.adbbridge

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/** Vectors produced by pc-client/e2e.js: the Kotlin side must interoperate byte for byte. */
class E2eTest {
    private val pcS = "4Mxfv8ObK/NGgGONVuX0YjwBqv+/mHRvfBTkTW6ctos="
    private val phS = "10/ZWUTzPbBQrag1mq8WWTR1IhOuHuVHq8BMIEFGE2U="
    private val pcPub = "BH+I0EUaqIB4UkxB6CARFhPQoRlXLxLGvjaJP2jIczU0EQxEAYa/fGwrPXRorxao2iKxvhEBifb9xCxw+LP8GrU="
    private val phPub = "BNjEOs535cypIjKX/WKIJ17aj+/jukLYRytNSIhniLbBvmQ8bYe8Sy+s6Fvwdwaqi5werFjdfimncj5v8z8Jn5M="
    private val phEph = "LZ+Y/C56HTmmCaSlIZa4EnSBmTKHS2eq9w5sDjtEyPE="
    private val pcHello = "0104c848f22f6af721de75c567d2aeb910838277759506451533e46793079efef2eab70dd00a100eb26b9e54a5b321a507e0ae94ae79259a7844dda25993ddbf0e04"
    private val phHello = "01042f14c0eac9f1ce0c0b3934b599e9237f784198f07b6f0bb49ff7842ba6a68e635ae2fbd9a55035b66fd21996d61b637b1b2934a78eb1dde0dc4615a8ad4c5708"
    private val pcConfirm = "5d70e0f9275f89becb3f2ffcbc62b2ae4c0935f0a6a1bf097573e2b9"
    private val phConfirm = "5281a484253a490a979e932b9cf9510cf92912abbcbfd855965ab4d9"
    private val pcFrame2 = "75607235862f1191593f1b1d3fc1a01ed386aa0fe7747420ae"

    private fun hex(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun hexOf(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    @Test fun publicKeysMatchNode() {
        assertEquals(pcPub, E2e.publicFromPrivate(pcS))
        assertEquals(phPub, E2e.publicFromPrivate(phS))
    }

    @Test fun safetyCodeMatchesNode() = assertEquals("26413 41722", E2e.safetyCode(pcPub, phPub))

    @Test fun handshakeInteroperates() {
        val hs = E2e.PhoneHandshake(phS, pcPub, Base64.getDecoder().decode(phEph))
        assertEquals(phHello, hexOf(hs.hello))
        val s = hs.finish(hex(pcHello))
        assertArrayEquals(E2e.CONFIRM, s.decrypt(hex(pcConfirm)))
        assertEquals("hello adb", String(s.decrypt(hex(pcFrame2))))
        assertEquals(phConfirm, hexOf(s.encrypt(E2e.CONFIRM)))
    }

    @Test fun wrongKeyFails() {
        val evil = E2e.generateStatic()
        val s = E2e.PhoneHandshake(evil.privB64, pcPub).finish(hex(pcHello))
        assertTrue(runCatching { s.decrypt(hex(pcConfirm)) }.isFailure)
    }

    @Test fun generatedKeysAreConsistent() {
        val k = E2e.generateStatic()
        assertEquals(k.pubB64, E2e.publicFromPrivate(k.privB64))
        assertTrue(E2e.validPublic(k.pubB64))
        assertTrue(!E2e.validPublic(Base64.getEncoder().encodeToString(ByteArray(65).also { it[0] = 4 })))
    }
}

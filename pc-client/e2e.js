'use strict';
// End-to-end encryption between the PC client and the phone app, so the relay only ever sees ciphertext.
// Mirror implementation: android/app/src/main/java/xyz/idlesys/adbbridge/E2e.kt (keep them in sync).
//
// Keys: each side has a static P-256 key pair (raw 32-byte private, 65-byte uncompressed public). Each side
// learns the peer's static public key once (through the hosted service at pairing time) and pins it. Users
// can compare the "safety code" (hash of both public keys) shown by the app and the PC to rule out a
// malicious server.
//
// Per stream (triple Diffie-Hellman, like Signal's X3DH without prekeys):
//   both send   HELLO = 0x01 || ephemeral public key (65 bytes)
//   dh1 = DH(e_pc, e_phone)   dh2 = DH(s_pc, e_phone)   dh3 = DH(e_pc, s_phone)
//   salt = SHA-256("adb-relay-e2e-v1" || s_pc || s_phone || e_pc || e_phone)
//   okm  = HKDF-SHA256(ikm = dh1||dh2||dh3, salt, info = "adb-relay e2e keys", 64)
//   key pc->phone = okm[0..32), key phone->pc = okm[32..64)
// Frames: AES-256-GCM, nonce = 4 zero bytes || 64-bit big-endian counter (per direction, from 0),
// one WebSocket binary message = ciphertext || 16-byte tag. The first frame each way is CONFIRM ("adb-relay-ok"),
// which proves both sides derived the same keys (i.e. hold the pinned static keys) before any adb byte flows.

const crypto = require('node:crypto');

const CURVE = 'prime256v1';
const VERSION = 1;
const HELLO_LEN = 66;
const CONFIRM = Buffer.from('adb-relay-ok');
const b64 = (b) => Buffer.from(b).toString('base64');
const unb64 = (s) => Buffer.from(String(s || ''), 'base64');

function generateStatic() {
  const e = crypto.createECDH(CURVE);
  e.generateKeys();
  return { priv: b64(e.getPrivateKey()), pub: b64(e.getPublicKey()) };
}

function publicFromPrivate(privB64) {
  const e = crypto.createECDH(CURVE);
  e.setPrivateKey(unb64(privB64));
  return b64(e.getPublicKey());
}

function validPublic(pubB64) {
  const p = unb64(pubB64);
  if (p.length !== 65 || p[0] !== 4) return false;
  try { crypto.ECDH.convertKey(p, CURVE, undefined, undefined, 'uncompressed'); return true; } catch { return false; }
}

/** 10-digit code both sides display; order-independent of who computes it (always pc first). */
function safetyCode(pcPubB64, phonePubB64) {
  const h = crypto.createHash('sha256').update('adb-relay-safety-v1').update(unb64(pcPubB64)).update(unb64(phonePubB64)).digest();
  const n = h.readBigUInt64BE(0) % 10_000_000_000n;
  const s = n.toString().padStart(10, '0');
  return `${s.slice(0, 5)} ${s.slice(5)}`;
}

function dh(priv, pub) {
  const e = crypto.createECDH(CURVE);
  e.setPrivateKey(priv);
  return e.computeSecret(pub);
}

class Cipher {
  constructor(sendKey, recvKey) { this.sk = sendKey; this.rk = recvKey; this.sn = 0n; this.rn = 0n; }
  static nonce(n) { const b = Buffer.alloc(12); b.writeBigUInt64BE(n, 4); return b; }
  encrypt(plain) {
    const c = crypto.createCipheriv('aes-256-gcm', this.sk, Cipher.nonce(this.sn++));
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  }
  /** Throws if the frame was tampered with, replayed, reordered or encrypted with another key. */
  decrypt(frame) {
    if (frame.length < 16) throw new Error('e2e: short frame');
    const d = crypto.createDecipheriv('aes-256-gcm', this.rk, Cipher.nonce(this.rn++));
    d.setAuthTag(frame.subarray(frame.length - 16));
    return Buffer.concat([d.update(frame.subarray(0, frame.length - 16)), d.final()]);
  }
}

/**
 * role: 'pc' | 'phone'. Returns { hello, finish(peerHello) -> Cipher }.
 * `ephemeralPriv` is only for test vectors.
 */
function handshake(role, staticPrivB64, peerStaticPubB64, ephemeralPriv) {
  if (role !== 'pc' && role !== 'phone') throw new Error('e2e: bad role');
  const sPriv = unb64(staticPrivB64);
  const sPub = unb64(publicFromPrivate(staticPrivB64));
  const peerS = unb64(peerStaticPubB64);
  if (!validPublic(peerStaticPubB64)) throw new Error('e2e: bad peer key');
  const e = crypto.createECDH(CURVE);
  if (ephemeralPriv) e.setPrivateKey(ephemeralPriv); else e.generateKeys();
  const ePub = e.getPublicKey();
  const hello = Buffer.concat([Buffer.from([VERSION]), ePub]);
  return {
    hello,
    finish(peerHello) {
      peerHello = Buffer.from(peerHello);
      if (peerHello.length !== HELLO_LEN || peerHello[0] !== VERSION) throw new Error('e2e: bad hello (peer too old?)');
      const peerE = peerHello.subarray(1);
      const ePriv = e.getPrivateKey();
      const [sPc, sPh, ePc, ePh] = role === 'pc' ? [sPub, peerS, ePub, peerE] : [peerS, sPub, peerE, ePub];
      const ikm = role === 'pc'
        ? Buffer.concat([dh(ePriv, peerE), dh(sPriv, peerE), dh(ePriv, peerS)])
        : Buffer.concat([dh(ePriv, peerE), dh(ePriv, peerS), dh(sPriv, peerE)]);
      const salt = crypto.createHash('sha256').update('adb-relay-e2e-v1').update(sPc).update(sPh).update(ePc).update(ePh).digest();
      const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('adb-relay e2e keys'), 64));
      const pc2ph = okm.subarray(0, 32), ph2pc = okm.subarray(32, 64);
      return role === 'pc' ? new Cipher(pc2ph, ph2pc) : new Cipher(ph2pc, pc2ph);
    },
  };
}

module.exports = { generateStatic, publicFromPrivate, validPublic, safetyCode, handshake, Cipher, CONFIRM, HELLO_LEN };

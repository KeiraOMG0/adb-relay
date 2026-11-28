'use strict';
// Passwords (scrypt), sessions (random cookie, only its SHA-256 stored), one-time links, rate limits.
const crypto = require('node:crypto');
const { q, now } = require('./db');
const { SESSION_DAYS, LINK_HOURS, SECURE } = require('./config');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 << 20 };
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}
const DUMMY = hashPassword('timing-equaliser');
function verifyPassword(pw, stored) {
  const parts = String(stored || DUMMY).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(got, want) && !!stored;
}

const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
function passwordProblem(pw) {
  pw = String(pw || '');
  if (pw.length < 10) return 'Password must be at least 10 characters';
  if (pw.length > 200) return 'Password is too long';
  return null;
}

// ---- sessions -------------------------------------------------------------
function createSession(userId, ip, ua) {
  const token = randomToken();
  q('INSERT INTO sessions(token_hash, user_id, created, expires, ip, ua) VALUES(?, ?, ?, ?, ?, ?)')
    .run(sha256(token), userId, now(), now() + SESSION_DAYS * 864e5, ip, String(ua || '').slice(0, 200));
  return token;
}
function cookieFor(token) {
  return `s=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${SECURE ? '; Secure' : ''}`;
}
const CLEAR_COOKIE = `s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE ? '; Secure' : ''}`;
function sessionUser(req) {
  const m = /(?:^|;\s*)s=([A-Za-z0-9_-]{20,100})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const s = q('SELECT user_id FROM sessions WHERE token_hash = ? AND expires > ?').get(sha256(m[1]), now());
  if (!s) return null;
  const u = q('SELECT * FROM users WHERE id = ?').get(s.user_id);
  if (!u || u.status === 'disabled') return null;
  return { ...u, sessionHash: sha256(m[1]) };
}
function endSession(hash) { q('DELETE FROM sessions WHERE token_hash = ?').run(hash); }
function endAllSessions(userId) { q('DELETE FROM sessions WHERE user_id = ?').run(userId); }

// ---- one-time links (set / reset password) ----------------------------------
function createLink(userId, purpose = 'set-password', hours = LINK_HOURS) {
  const token = randomToken();
  q('DELETE FROM links WHERE user_id = ? AND purpose = ?').run(userId, purpose);
  q('INSERT INTO links(token_hash, user_id, purpose, expires) VALUES(?, ?, ?, ?)').run(sha256(token), userId, purpose, now() + hours * 36e5);
  return token;
}
function takeLink(token, purpose = 'set-password') {
  const h = sha256(token);
  const l = q('SELECT * FROM links WHERE token_hash = ? AND purpose = ? AND expires > ?').get(h, purpose, now());
  if (l) q('DELETE FROM links WHERE token_hash = ?').run(h);
  return l || null;
}
function peekLink(token, purpose = 'set-password') {
  return q('SELECT * FROM links WHERE token_hash = ? AND purpose = ? AND expires > ?').get(sha256(token), purpose, now()) || null;
}

// ---- rate limits (in memory, token buckets) ----------------------------------
const buckets = new Map();
/** Returns true if allowed. `perHour` events per key, burst = `burst`. */
function allow(key, perHour, burst = perHour) {
  const t = now();
  let b = buckets.get(key);
  if (!b) { b = { tokens: burst, at: t }; buckets.set(key, b); }
  b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 36e5) * perHour);
  b.at = t;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}
setInterval(() => { const t = now(); for (const [k, b] of buckets) if (t - b.at > 6 * 36e5) buckets.delete(k); }, 36e5).unref();

module.exports = {
  sha256, randomToken, hashPassword, verifyPassword, USERNAME_RE, passwordProblem,
  createSession, cookieFor, CLEAR_COOKIE, sessionUser, endSession, endAllSessions,
  createLink, takeLink, peekLink, allow,
};

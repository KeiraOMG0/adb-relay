'use strict';
// JSON API for the website, the phone app's pairing call and the PC client.
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const cfg = require('./config');
const { q, now, setting, setSetting, allSettings, audit, limitsOf } = require('./db');
const A = require('./auth');
const relay = require('./relay');

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };

// Crockford base32 without I L O U: unambiguous when read aloud or typed on a phone.
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function newCode() {
  const b = crypto.randomBytes(10);
  let s = '';
  for (const x of b) s += ALPHA[x & 31];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
const newKey = (prefix) => `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
const validPub = (p) => {
  try {
    const b = Buffer.from(String(p || ''), 'base64');
    if (b.length !== 65 || b[0] !== 4) return false;
    crypto.ECDH.convertKey(b, 'prime256v1');
    return true;
  } catch { return false; }
};
const NAME_RE = /^[\p{L}\p{N} _.'()-]{1,40}$/u;

function publicUser(u) {
  return {
    id: u.id, username: u.username, role: u.role, status: u.status, note: u.note,
    created: u.created, lastLogin: u.last_login, limits: limitsOf(u),
    custom: { maxDevices: u.max_devices, rateKBps: u.rate_kbps, dailyMB: u.daily_mb },
    usageToday: relay.usageOf(u.id).bytes,
  };
}

function deviceView(d) {
  const { e2eSafetyCode } = module.exports;
  return {
    id: d.id, name: d.name, created: d.created, lastSeen: d.last_seen,
    phonePaired: !!d.phone_key_hash, pcPaired: !!d.pc_key_hash,
    safetyCode: d.phone_pub && d.pc_pub ? e2eSafetyCode(d.pc_pub, d.phone_pub) : null,
    ...relay.live(d.id),
  };
}

function e2eSafetyCode(pcPub, phonePub) {
  const h = crypto.createHash('sha256').update('adb-relay-safety-v1').update(Buffer.from(pcPub, 'base64')).update(Buffer.from(phonePub, 'base64')).digest();
  const s = (h.readBigUInt64BE(0) % 10_000_000_000n).toString().padStart(10, '0');
  return `${s.slice(0, 5)} ${s.slice(5)}`;
}

async function pairCodes(deviceId) {
  q('DELETE FROM pair_codes WHERE device_id = ?').run(deviceId);
  const exp = now() + cfg.PAIR_CODE_MINUTES * 60e3;
  const phone = newCode(), pc = newCode();
  q('INSERT INTO pair_codes(code_hash, device_id, kind, expires) VALUES(?, ?, ?, ?)').run(A.sha256(normCode(phone)), deviceId, 'phone', exp);
  q('INSERT INTO pair_codes(code_hash, device_id, kind, expires) VALUES(?, ?, ?, ?)').run(A.sha256(normCode(pc)), deviceId, 'pc', exp);
  const phoneUrl = `${cfg.PUBLIC_URL}/p/${phone}`;
  return {
    expires: exp,
    phone: { code: phone, url: phoneUrl, qr: await QRCode.toString(phoneUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) },
    pc: { code: pc, command: `adb-bridge pair ${pc} --server ${cfg.PUBLIC_URL}` },
  };
}

const ownDevice = (user, id) => q('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(String(id), user.id) || fail(404, 'No such device');
const rank = { user: 0, admin: 1, owner: 2 };
const isAdmin = (u) => rank[u.role] >= 1;

function requireUser(ctx) {
  if (!ctx.user) fail(401, 'Not signed in');
  if (ctx.user.status !== 'active') fail(403, ctx.user.status === 'pending' ? 'Your account is waiting for approval' : 'Account disabled');
  return ctx.user;
}
function requireAdmin(ctx) {
  const u = requireUser(ctx);
  if (!isAdmin(u)) fail(403, 'Admins only');
  return u;
}
function int(v, min, max) {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail(400, `Value must be a whole number between ${min} and ${max}`);
  return n;
}

const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn });

// ---- public -------------------------------------------------------------------
route('GET', '/api/info', () => ({
  signupMode: setting('signupMode'), appDownload: cfg.APP_DOWNLOAD_URL, repo: cfg.REPO_URL, operator: cfg.OPERATOR,
  limits: { maxDevices: setting('maxDevices'), rateKBps: setting('rateKBps'), dailyMB: setting('dailyMB') },
}));

route('GET', '/api/me', (ctx) => {
  if (!ctx.user) fail(401, 'Not signed in');
  return { user: publicUser(ctx.user) };
});

route('POST', '/api/signup', (ctx) => {
  const { username, password, note, agree } = ctx.body;
  const mode = setting('signupMode');
  if (mode === 'closed') fail(403, 'Sign-ups are closed right now');
  if (!A.allow(`signup:${ctx.ip}`, 3, 3)) fail(429, 'Too many sign-ups from your network, try again later');
  if (!A.USERNAME_RE.test(String(username || ''))) fail(400, 'Username: 3-32 letters, digits, . _ or -');
  const pp = A.passwordProblem(password); if (pp) fail(400, pp);
  if (agree !== true) fail(400, 'You have to accept the rules');
  if (q('SELECT COUNT(*) n FROM users').get().n >= setting('maxUsers')) fail(403, 'This site is full right now');
  if (q('SELECT 1 FROM users WHERE username = ?').get(username)) fail(409, 'That username is taken');
  const status = mode === 'open' ? 'active' : 'pending';
  const r = q('INSERT INTO users(username, pass, status, note, created) VALUES(?, ?, ?, ?, ?)')
    .run(username, A.hashPassword(password), status, String(note || '').slice(0, 300), now());
  audit(Number(r.lastInsertRowid), ctx.ip, 'signup', status);
  const token = A.createSession(Number(r.lastInsertRowid), ctx.ip, ctx.req.headers['user-agent']);
  ctx.setCookie(A.cookieFor(token));
  return { status };
});

route('POST', '/api/login', (ctx) => {
  const { username, password } = ctx.body;
  if (!A.allow(`login-ip:${ctx.ip}`, 30, 10) || !A.allow(`login-user:${String(username).toLowerCase()}`, 20, 8)) {
    fail(429, 'Too many attempts, wait a few minutes');
  }
  const u = q('SELECT * FROM users WHERE username = ?').get(String(username || ''));
  if (!A.verifyPassword(password, u?.pass)) {
    audit(u?.id, ctx.ip, 'login.fail', String(username).slice(0, 40));
    fail(401, 'Wrong username or password');
  }
  if (u.status === 'disabled') fail(403, 'Account disabled');
  q('UPDATE users SET last_login = ? WHERE id = ?').run(now(), u.id);
  audit(u.id, ctx.ip, 'login');
  ctx.setCookie(A.cookieFor(A.createSession(u.id, ctx.ip, ctx.req.headers['user-agent'])));
  return { status: u.status };
});

route('POST', '/api/logout', (ctx) => {
  if (ctx.user) A.endSession(ctx.user.sessionHash);
  ctx.setCookie(A.CLEAR_COOKIE);
  return {};
});

route('GET', '/api/link/:token', (ctx) => {
  const l = A.peekLink(ctx.params.token);
  if (!l) fail(404, 'This link is invalid or has expired');
  return { username: q('SELECT username FROM users WHERE id = ?').get(l.user_id).username };
});

route('POST', '/api/set-password', (ctx) => {
  if (!A.allow(`link:${ctx.ip}`, 30, 10)) fail(429, 'Too many attempts');
  const pp = A.passwordProblem(ctx.body.password); if (pp) fail(400, pp);
  const l = A.takeLink(String(ctx.body.token || ''));
  if (!l) fail(404, 'This link is invalid or has expired');
  q('UPDATE users SET pass = ? WHERE id = ?').run(A.hashPassword(ctx.body.password), l.user_id);
  A.endAllSessions(l.user_id);
  audit(l.user_id, ctx.ip, 'password.set-via-link');
  ctx.setCookie(A.cookieFor(A.createSession(l.user_id, ctx.ip, ctx.req.headers['user-agent'])));
  return {};
});

// Called by the phone app and by `adb-bridge pair`. The code is single-use; the response is the only time the
// device key is ever shown (only its hash is stored).
route('POST', '/api/pair', (ctx) => {
  if (!A.allow(`pair:${ctx.ip}`, 20, 10)) fail(429, 'Too many attempts, wait a few minutes');
  const { code, kind, publicKey } = ctx.body;
  if (kind !== 'phone' && kind !== 'pc') fail(400, 'kind must be phone or pc');
  if (!validPub(publicKey)) fail(400, 'Invalid public key (update the app / client)');
  const h = A.sha256(normCode(code));
  const pc = q('SELECT * FROM pair_codes WHERE code_hash = ? AND kind = ? AND expires > ?').get(h, kind, now());
  if (!pc) { audit(null, ctx.ip, 'pair.fail', kind); fail(404, 'Unknown or expired pairing code'); }
  q('DELETE FROM pair_codes WHERE code_hash = ?').run(h);
  const dev = q('SELECT d.*, u.status ustatus FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ?').get(pc.device_id);
  if (!dev || dev.ustatus !== 'active') fail(403, 'Account not active');
  const key = newKey(kind === 'phone' ? 'ph' : 'pc');
  if (kind === 'phone') q('UPDATE devices SET phone_key_hash = ?, phone_pub = ? WHERE id = ?').run(A.sha256(key), publicKey, dev.id);
  else q('UPDATE devices SET pc_key_hash = ?, pc_pub = ? WHERE id = ?').run(A.sha256(key), publicKey, dev.id);
  relay.kick({ deviceId: dev.id }, 're-paired');
  audit(dev.user_id, ctx.ip, `pair.${kind}`, dev.name);
  const fresh = q('SELECT * FROM devices WHERE id = ?').get(dev.id);
  return {
    relay: cfg.PUBLIC_WS, token: key, device: dev.id, name: dev.name, server: cfg.PUBLIC_URL,
    peer: kind === 'phone' ? fresh.pc_pub : fresh.phone_pub,
  };
});

// PC client status (Bearer PC key).
route('GET', '/api/client/status', (ctx) => {
  const t = (/^Bearer\s+(\S+)$/.exec(ctx.req.headers.authorization || '') || [])[1];
  const d = t && q('SELECT d.*, u.max_devices, u.rate_kbps, u.daily_mb, u.status ustatus FROM devices d JOIN users u ON u.id = d.user_id WHERE d.pc_key_hash = ?').get(A.sha256(t));
  if (!d) fail(401, 'Unknown key (re-pair this PC)');
  return {
    device: d.name, accountActive: d.ustatus === 'active', phonePaired: !!d.phone_pub, peer: d.phone_pub,
    ...relay.live(d.id), usageToday: relay.usageOf(d.user_id).bytes, limits: limitsOf(d),
  };
});

// ---- signed-in users ------------------------------------------------------------
route('POST', '/api/password', (ctx) => {
  const u = ctx.user || fail(401, 'Not signed in');
  if (!A.verifyPassword(ctx.body.old, u.pass)) fail(401, 'Current password is wrong');
  const pp = A.passwordProblem(ctx.body.password); if (pp) fail(400, pp);
  q('UPDATE users SET pass = ? WHERE id = ?').run(A.hashPassword(ctx.body.password), u.id);
  A.endAllSessions(u.id);
  ctx.setCookie(A.cookieFor(A.createSession(u.id, ctx.ip, ctx.req.headers['user-agent'])));
  audit(u.id, ctx.ip, 'password.change');
  return {};
});

route('POST', '/api/account/delete', (ctx) => {
  const u = ctx.user || fail(401, 'Not signed in');
  if (u.role === 'owner') fail(400, 'The owner account cannot be deleted here');
  if (!A.verifyPassword(ctx.body.password, u.pass)) fail(401, 'Password is wrong');
  relay.kick({ userId: u.id }, 'account deleted');
  q('DELETE FROM users WHERE id = ?').run(u.id);
  audit(null, ctx.ip, 'account.delete', u.username);
  ctx.setCookie(A.CLEAR_COOKIE);
  return {};
});

route('GET', '/api/devices', (ctx) => {
  const u = requireUser(ctx);
  return { devices: q('SELECT * FROM devices WHERE user_id = ? ORDER BY created').all(u.id).map(deviceView), limits: limitsOf(u), usageToday: relay.usageOf(u.id).bytes };
});

route('POST', '/api/devices', async (ctx) => {
  const u = requireUser(ctx);
  const name = String(ctx.body.name || '').trim();
  if (!NAME_RE.test(name)) fail(400, 'Name: up to 40 letters, digits, spaces and . _ - \' ( )');
  if (q('SELECT COUNT(*) n FROM devices WHERE user_id = ?').get(u.id).n >= limitsOf(u).maxDevices) fail(403, `You can have at most ${limitsOf(u).maxDevices} phones`);
  const id = crypto.randomBytes(9).toString('base64url');
  q('INSERT INTO devices(id, user_id, name, created) VALUES(?, ?, ?, ?)').run(id, u.id, name, now());
  audit(u.id, ctx.ip, 'device.create', name);
  return { device: deviceView(q('SELECT * FROM devices WHERE id = ?').get(id)), pairing: await pairCodes(id) };
});

route('POST', '/api/devices/:id/pair', async (ctx) => {
  const d = ownDevice(requireUser(ctx), ctx.params.id);
  audit(d.user_id, ctx.ip, 'device.pair-codes', d.name);
  return { pairing: await pairCodes(d.id) };
});

route('POST', '/api/devices/:id/rename', (ctx) => {
  const d = ownDevice(requireUser(ctx), ctx.params.id);
  const name = String(ctx.body.name || '').trim();
  if (!NAME_RE.test(name)) fail(400, 'Invalid name');
  q('UPDATE devices SET name = ? WHERE id = ?').run(name, d.id);
  return {};
});

route('POST', '/api/devices/:id/kick', (ctx) => {
  const d = ownDevice(requireUser(ctx), ctx.params.id);
  relay.kick({ deviceId: d.id }, 'disconnected from the dashboard');
  return {};
});

route('DELETE', '/api/devices/:id', (ctx) => {
  const d = ownDevice(requireUser(ctx), ctx.params.id);
  relay.kick({ deviceId: d.id }, 'device removed');
  q('DELETE FROM devices WHERE id = ?').run(d.id);
  audit(d.user_id, ctx.ip, 'device.delete', d.name);
  return {};
});

// ---- admin ------------------------------------------------------------------------
route('GET', '/api/admin/overview', (ctx) => {
  requireAdmin(ctx);
  const users = q('SELECT * FROM users ORDER BY status = \'pending\' DESC, created DESC').all().map((u) => ({
    ...publicUser(u), devices: q('SELECT COUNT(*) n FROM devices WHERE user_id = ?').get(u.id).n,
  }));
  const devices = q('SELECT d.*, u.username FROM devices d JOIN users u ON u.id = d.user_id ORDER BY d.created DESC').all()
    .map((d) => ({ ...deviceView(d), username: d.username, userId: d.user_id }));
  return { users, devices, settings: allSettings(), stats: relay.stats() };
});

route('GET', '/api/admin/audit', (ctx) => {
  requireAdmin(ctx);
  return {
    entries: q(`SELECT a.ts, a.ip, a.action, a.detail, u.username FROM audit a LEFT JOIN users u ON u.id = a.user_id
                ORDER BY a.id DESC LIMIT 300`).all(),
  };
});

function targetUser(ctx) {
  const me = requireAdmin(ctx);
  const t = q('SELECT * FROM users WHERE id = ?').get(Number(ctx.params.id)) || fail(404, 'No such user');
  if (t.id !== me.id && rank[t.role] >= rank[me.role]) fail(403, 'You can\'t manage an account with the same or a higher role');
  return { me, t };
}

route('POST', '/api/admin/users/:id', (ctx) => {
  const { me, t } = targetUser(ctx);
  const b = ctx.body;
  if (b.status !== undefined) {
    if (!['pending', 'active', 'disabled'].includes(b.status)) fail(400, 'Bad status');
    if (t.id === me.id) fail(400, 'You can\'t change your own status');
    q('UPDATE users SET status = ? WHERE id = ?').run(b.status, t.id);
    if (b.status !== 'active') { relay.kick({ userId: t.id }, 'account ' + b.status); }
    if (b.status === 'disabled') A.endAllSessions(t.id);
    audit(me.id, ctx.ip, `admin.status.${b.status}`, t.username);
  }
  if (b.role !== undefined) {
    if (me.role !== 'owner') fail(403, 'Only the owner can change roles');
    if (!['user', 'admin'].includes(b.role) || t.id === me.id) fail(400, 'Bad role');
    q('UPDATE users SET role = ? WHERE id = ?').run(b.role, t.id);
    audit(me.id, ctx.ip, `admin.role.${b.role}`, t.username);
  }
  if (b.limits) {
    q('UPDATE users SET max_devices = ?, rate_kbps = ?, daily_mb = ? WHERE id = ?').run(
      int(b.limits.maxDevices, 0, 100), int(b.limits.rateKBps, 16, 1048576), int(b.limits.dailyMB, 1, 10485760), t.id);
    audit(me.id, ctx.ip, 'admin.limits', `${t.username} ${JSON.stringify(b.limits)}`);
  }
  return {};
});

route('POST', '/api/admin/users/:id/reset-link', (ctx) => {
  const { me, t } = targetUser(ctx);
  const token = A.createLink(t.id);
  audit(me.id, ctx.ip, 'admin.reset-link', t.username);
  return { link: `${cfg.PUBLIC_URL}/set-password#${token}`, hours: cfg.LINK_HOURS };
});

route('DELETE', '/api/admin/users/:id', (ctx) => {
  const { me, t } = targetUser(ctx);
  if (t.id === me.id) fail(400, 'You can\'t delete yourself');
  relay.kick({ userId: t.id }, 'account deleted');
  q('DELETE FROM users WHERE id = ?').run(t.id);
  audit(me.id, ctx.ip, 'admin.delete-user', t.username);
  return {};
});

route('POST', '/api/admin/devices/:id/kick', (ctx) => {
  const me = requireAdmin(ctx);
  const d = q('SELECT * FROM devices WHERE id = ?').get(String(ctx.params.id)) || fail(404, 'No such device');
  relay.kick({ deviceId: d.id }, 'disconnected by an admin');
  audit(me.id, ctx.ip, 'admin.kick', d.name);
  return {};
});

route('POST', '/api/admin/settings', (ctx) => {
  const me = requireAdmin(ctx);
  const b = ctx.body;
  if (b.signupMode !== undefined) {
    if (!['closed', 'approval', 'open'].includes(b.signupMode)) fail(400, 'Bad sign-up mode');
    setSetting('signupMode', b.signupMode);
  }
  const nums = { maxDevices: [0, 100], rateKBps: [16, 1048576], dailyMB: [1, 10485760], maxStreamsPerDevice: [1, 64], maxStreamsTotal: [1, 10000], maxUsers: [1, 100000] };
  for (const [k, [lo, hi]] of Object.entries(nums)) if (b[k] !== undefined) setSetting(k, int(b[k], lo, hi));
  audit(me.id, ctx.ip, 'admin.settings', JSON.stringify(b).slice(0, 300));
  return { settings: allSettings() };
});

async function dispatch(ctx) {
  for (const r of routes) {
    if (r.method !== ctx.method) continue;
    const m = r.re.exec(ctx.path);
    if (m) { ctx.params = m.groups || {}; return r.fn(ctx); }
  }
  fail(404, 'Not found');
}

module.exports = { dispatch, HttpError, e2eSafetyCode, normCode };

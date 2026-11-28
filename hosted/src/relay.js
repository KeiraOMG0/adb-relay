'use strict';
// Multi-user relay. Same wire protocol as relay/server.js, but every key belongs to one device of one
// account, and the hosted service requires end-to-end encryption:
//   phone  WS /phone/control  (Bearer phone key)  <- {"type":"open","id","e2e":true,"peer":<pc public key>}
//   PC     WS /pc             (Bearer PC key)     <- {"type":"hello","e2e":true,"peer":<phone public key>,"device":name}
//   phone  WS /phone/data?id= (Bearer phone key)
// After that the relay only copies (encrypted) binary frames, with per-device rate limits, per-user daily
// quotas and stream caps. It never sees adb traffic in the clear.
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { q, now, setting, audit, limitsOf } = require('./db');
const { sha256, allow } = require('./auth');

const HIGH_WATER = 1 << 20;
const OPEN_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 25_000;

const phones = new Map();   // deviceId -> control ws
const pending = new Map();  // streamId -> { device, pcWs, early, hold, timer }
const streams = new Map();  // deviceId -> Set<{ pc, phone }>
const usage = new Map();    // userId -> { day, bytes, dirty }
const buckets = new Map();  // deviceId -> { tokens, at }
let total = 0;

const today = () => new Date().toISOString().slice(0, 10);

function usageOf(userId) {
  let u = usage.get(userId);
  const d = today();
  if (!u) {
    const row = q('SELECT bytes_day, bytes_today FROM users WHERE id = ?').get(userId);
    u = { day: d, bytes: row && row.bytes_day === d ? row.bytes_today : 0, dirty: false };
    usage.set(userId, u);
  }
  if (u.day !== d) { u.day = d; u.bytes = 0; u.dirty = true; }
  return u;
}
function flushUsage() {
  for (const [userId, u] of usage) {
    if (!u.dirty) continue;
    q('UPDATE users SET bytes_day = ?, bytes_today = ? WHERE id = ?').run(u.day, u.bytes, userId);
    u.dirty = false;
  }
}
setInterval(flushUsage, 30_000).unref();

function deviceByKey(kind, token) {
  const col = kind === 'phone' ? 'phone_key_hash' : 'pc_key_hash';
  const d = q(`SELECT d.*, u.status AS user_status, u.max_devices, u.rate_kbps, u.daily_mb
               FROM devices d JOIN users u ON u.id = d.user_id WHERE d.${col} = ?`).get(sha256(token));
  return d && d.user_status === 'active' ? d : null;
}

const bearer = (req) => (/^Bearer\s+(\S{20,200})$/.exec(req.headers.authorization || '') || [])[1];
const reject = (socket, status, text) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

function onPhoneControl(ws, dev, ip) {
  const prev = phones.get(dev.id);
  if (prev) prev.close(4000, 'replaced by a newer connection');
  phones.set(dev.id, ws);
  ws.meta = { since: now(), ip };
  q('UPDATE devices SET last_seen = ? WHERE id = ?').run(now(), dev.id);
  ws.on('close', () => {
    if (phones.get(dev.id) === ws) {
      phones.delete(dev.id);
      q('UPDATE devices SET last_seen = ? WHERE id = ?').run(now(), dev.id);
    }
  });
}

/** Charges `n` bytes to the device's bucket and the user's quota. Returns ms to wait, or -1 if over quota. */
function charge(dev, n) {
  const lim = limitsOf(dev);
  const u = usageOf(dev.user_id);
  u.bytes += n;
  u.dirty = true;
  if (u.bytes > lim.dailyMB * 1048576) return -1;
  const rate = lim.rateKBps * 1024;
  let b = buckets.get(dev.id);
  const t = now();
  if (!b) { b = { tokens: rate, at: t }; buckets.set(dev.id, b); }
  b.tokens = Math.min(rate, b.tokens + ((t - b.at) / 1000) * rate);
  b.at = t;
  b.tokens -= n;
  return b.tokens >= 0 ? 0 : Math.ceil((-b.tokens / rate) * 1000);
}

function forward(src, dst, dev, closeBoth) {
  let paused = false;
  let throttled = false;
  const maybeResume = () => {
    if (paused && !throttled && dst.bufferedAmount < HIGH_WATER / 2) { paused = false; src.resume(); }
  };
  src.on('message', (data) => {
    if (dst.readyState !== WebSocket.OPEN) return;
    const wait = charge(dev, data.length);
    if (wait < 0) { closeBoth(4029, 'daily data limit reached'); return; }
    dst.send(data, { binary: true }, maybeResume);
    if (wait > 0 && !throttled) {
      throttled = true; paused = true; src.pause();
      setTimeout(() => { throttled = false; maybeResume(); }, wait);
    } else if (!paused && dst.bufferedAmount >= HIGH_WATER) { paused = true; src.pause(); }
  });
}

function onPc(ws, dev, ip) {
  const control = phones.get(dev.id);
  if (!control || control.readyState !== WebSocket.OPEN) return ws.close(4004, 'phone offline');
  if (!dev.phone_pub || !dev.pc_pub) return ws.close(4003, 'device not fully paired');
  if (usageOf(dev.user_id).bytes > limitsOf(dev).dailyMB * 1048576) return ws.close(4029, 'daily data limit reached');
  const set = streams.get(dev.id);
  if ((set ? set.size : 0) + [...pending.values()].filter((p) => p.device.id === dev.id).length >= setting('maxStreamsPerDevice')) {
    return ws.close(4013, 'too many connections for this device');
  }
  if (total >= setting('maxStreamsTotal')) return ws.close(4013, 'relay is full, try again later');

  const id = crypto.randomBytes(16).toString('hex');
  const early = [];
  const hold = (data) => { early.push(data); if (early.length === 64) ws.pause(); };
  ws.on('message', hold);
  const timer = setTimeout(() => { pending.delete(id); ws.close(4008, 'phone did not answer'); }, OPEN_TIMEOUT_MS);
  pending.set(id, { device: dev, pcWs: ws, early, hold, timer });
  ws.on('close', () => { const p = pending.get(id); if (p) { clearTimeout(p.timer); pending.delete(id); } });
  ws.send(JSON.stringify({ type: 'hello', e2e: true, peer: dev.phone_pub, device: dev.name }));
  control.send(JSON.stringify({ type: 'open', id, e2e: true, peer: dev.pc_pub }));
}

function onPhoneData(ws, dev, url) {
  const id = url.searchParams.get('id') || '';
  const p = pending.get(id);
  if (!p || p.device.id !== dev.id) return ws.close(4004, 'unknown stream');
  pending.delete(id);
  clearTimeout(p.timer);
  const pc = p.pcWs;
  pc.off('message', p.hold);
  for (const data of p.early) ws.send(data, { binary: true });

  const pair = { pc, phone: ws };
  if (!streams.has(dev.id)) streams.set(dev.id, new Set());
  streams.get(dev.id).add(pair);
  total++;
  let done = false;
  const closeBoth = (code = 1000, reason = '') => {
    if (done) return;
    done = true;
    total--;
    streams.get(dev.id)?.delete(pair);
    for (const s of [ws, pc]) if (s.readyState <= WebSocket.OPEN) s.close(code, reason);
  };
  forward(pc, ws, dev, closeBoth);
  forward(ws, pc, dev, closeBoth);
  pc.resume();
  ws.once('close', () => closeBoth());
  pc.once('close', () => closeBoth());
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 << 20, perMessageDeflate: false });

function handleUpgrade(req, socket, head, ip) {
  let url;
  try { url = new URL(req.url, 'http://relay'); } catch { return reject(socket, 400, 'Bad Request'); }
  const route = url.pathname;
  if (!['/phone/control', '/phone/data', '/pc'].includes(route)) return reject(socket, 404, 'Not Found');
  const token = bearer(req);
  const dev = token && deviceByKey(route === '/pc' ? 'pc' : 'phone', token);
  if (!dev) {
    if (allow(`reject-log:${ip}`, 30, 10)) audit(null, ip, 'relay.reject', route);  // don't let junk fill the log
    return reject(socket, 401, 'Unauthorized');
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    ws.deviceId = dev.id;
    ws.userId = dev.user_id;
    ws.keyCol = route === '/pc' ? 'pc_key_hash' : 'phone_key_hash';
    ws.keyHash = sha256(token);
    if (route === '/phone/control') onPhoneControl(ws, dev, ip);
    else if (route === '/phone/data') onPhoneData(ws, dev, url);
    else onPc(ws, dev, ip);
  });
}

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, PING_INTERVAL_MS).unref();

// Re-check every connection against the database, so changes made elsewhere (admin CLI, another
// process) take effect: disabled users, deleted devices and replaced keys get disconnected.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.keyHash) continue;
    const ok = q(`SELECT 1 FROM devices d JOIN users u ON u.id = d.user_id
                  WHERE d.id = ? AND u.status = 'active' AND d.${ws.keyCol} = ?`).get(ws.deviceId, ws.keyHash);
    if (!ok) ws.close(4001, 'access revoked');
  }
}, 30_000).unref();

/** Disconnects everything belonging to a device (or, with `userId`, to all of a user's devices). */
function kick({ deviceId, userId }, reason = 'disconnected by the server') {
  for (const ws of wss.clients) {
    if ((deviceId && ws.deviceId === deviceId) || (userId && ws.userId === userId)) ws.close(4001, reason);
  }
}

function live(deviceId) {
  const c = phones.get(deviceId);
  return {
    online: !!c && c.readyState === WebSocket.OPEN,
    since: c?.meta.since || null,
    streams: streams.get(deviceId)?.size || 0,
  };
}

function stats() {
  return { phonesOnline: phones.size, streams: total, clients: wss.clients.size };
}

module.exports = { handleUpgrade, kick, live, usageOf, flushUsage, stats, wss };

'use strict';
// adb-bridge relay.
//
// The phone keeps a "control" WebSocket open at /phone/control. When the PC
// client opens /pc (one WebSocket per ADB TCP connection), the relay tells the
// phone {"type":"open","id":...}; the phone dials 127.0.0.1:<adbd port>, opens
// /phone/data?id=..., and the relay pipes the two WebSockets together.
// Every endpoint requires `Authorization: Bearer <RELAY_TOKEN>`.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN_FILE = process.env.RELAY_TOKEN_FILE || path.join(__dirname, 'token.txt');
let TOKEN = process.env.RELAY_TOKEN || '';
if (!TOKEN) {
  try { TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { /* checked below */ }
}
// Optional TLS listener for phones on the same LAN (self-signed cert, pinned by the app),
// so their traffic doesn't detour through Cloudflare. Disabled when LAN_PORT=0 or no cert.
const LAN_PORT = Number(process.env.LAN_PORT ?? 8789);
const LAN_HOST = process.env.LAN_HOST || '0.0.0.0';
const LAN_CERT = path.join(__dirname, 'lan-cert.pem');
const LAN_KEY = path.join(__dirname, 'lan-key.pem');
const HIGH_WATER = 1 << 20; // pause the sender when the receiver has this much unsent
const OPEN_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 25_000; // Cloudflare closes WebSockets idle for ~100 s
const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;

if (TOKEN.length < 24) {
  console.error(`Set RELAY_TOKEN, or put a random secret of at least 24 characters in ${TOKEN_FILE}.`);
  process.exit(1);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const tokenDigest = sha256(TOKEN);

function isAuthorized(req) {
  const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '');
  return !!m && crypto.timingSafeEqual(sha256(m[1]), tokenDigest);
}

const log = (...args) => console.log(new Date().toISOString(), ...args);
const clientIp = (req) =>
  req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress;

const phones = new Map();  // device -> control WebSocket
const pending = new Map(); // stream id -> { device, pcWs, pcStream, timer }

function rejectUpgrade(socket, status, text) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function onPhoneControl(ws, device, req) {
  const previous = phones.get(device);
  if (previous) previous.close(4000, 'replaced by a newer connection');
  phones.set(device, ws);
  ws.meta = { since: new Date().toISOString(), ip: clientIp(req) };
  log(`phone "${device}" online from ${ws.meta.ip}`);
  ws.on('close', () => {
    if (phones.get(device) === ws) {
      phones.delete(device);
      log(`phone "${device}" offline`);
    }
  });
}

// Forwards binary messages src -> dst. Pauses src while dst has a backlog so a
// slow side can't make the relay buffer unboundedly. No stream wrappers: each
// message goes straight to the other socket.
function forward(src, dst) {
  let paused = false;
  const resume = () => {
    if (paused && dst.bufferedAmount < HIGH_WATER / 2) {
      paused = false;
      src.resume();
    }
  };
  src.on('message', (data) => {
    if (dst.readyState !== WebSocket.OPEN) return;
    dst.send(data, { binary: true }, resume);
    if (!paused && dst.bufferedAmount >= HIGH_WATER) {
      paused = true;
      src.pause();
    }
  });
}

function onPc(ws, device, req) {
  const control = phones.get(device);
  if (!control || control.readyState !== WebSocket.OPEN) {
    ws.close(4004, 'device offline');
    return;
  }
  const id = crypto.randomBytes(16).toString('hex');
  // Hold what the PC sends before the phone answers; stop reading once there is
  // a bit queued so a chatty client can't fill memory.
  const early = [];
  const hold = (data) => {
    early.push(data);
    if (early.length === 64) ws.pause();
  };
  ws.on('message', hold);
  const timer = setTimeout(() => {
    pending.delete(id);
    ws.close(4008, 'device did not answer');
  }, OPEN_TIMEOUT_MS);
  pending.set(id, { device, pcWs: ws, early, hold, timer });
  ws.on('close', () => {
    const p = pending.get(id);
    if (p) {
      clearTimeout(p.timer);
      pending.delete(id);
    }
  });
  control.send(JSON.stringify({ type: 'open', id }));
  log(`stream ${id.slice(0, 8)} requested for "${device}" from ${clientIp(req)}`);
}

function onPhoneData(ws, device, url, viaLan) {
  const id = url.searchParams.get('id') || '';
  const p = pending.get(id);
  if (!p || p.device !== device) {
    ws.close(4004, 'unknown stream');
    return;
  }
  pending.delete(id);
  clearTimeout(p.timer);

  const pc = p.pcWs;
  pc.off('message', p.hold);
  for (const data of p.early) ws.send(data, { binary: true });
  forward(pc, ws);
  forward(ws, pc);
  pc.resume();

  const started = Date.now();
  let done = false;
  const closeBoth = () => {
    if (done) return;
    done = true;
    for (const s of [ws, pc]) if (s.readyState <= WebSocket.OPEN) s.close();
    log(`stream ${id.slice(0, 8)} closed after ${Math.round((Date.now() - started) / 1000)}s`);
  };
  ws.once('close', closeBoth);
  pc.once('close', closeBoth);
  log(`stream ${id.slice(0, 8)} connected${viaLan ? ' (LAN)' : ''}`);
}

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok\n');
    return;
  }
  if (req.url === '/status' && isAuthorized(req)) {
    const list = [...phones].map(([device, ws]) => ({ device, ...ws.meta }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ phones: list, activeStreams: Math.floor((wss.clients.size - phones.size) / 2) }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 << 20, perMessageDeflate: false });

function onUpgrade(req, socket, head, viaLan) {
  let url;
  try {
    url = new URL(req.url, 'http://relay');
  } catch {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }
  const route = url.pathname;
  if (!['/phone/control', '/phone/data', '/pc'].includes(route)) return rejectUpgrade(socket, 404, 'Not Found');
  if (!isAuthorized(req)) {
    log(`rejected unauthorized ${route} from ${clientIp(req)}`);
    return rejectUpgrade(socket, 401, 'Unauthorized');
  }
  const device = url.searchParams.get('device') || 'default';
  if (!DEVICE_RE.test(device)) return rejectUpgrade(socket, 400, 'Bad Request');

  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    if (route === '/phone/control') onPhoneControl(ws, device, req);
    else if (route === '/phone/data') onPhoneData(ws, device, url, viaLan);
    else onPc(ws, device, req);
  });
}

server.on('upgrade', (req, socket, head) => onUpgrade(req, socket, head, false));

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, PING_INTERVAL_MS);

server.listen(PORT, HOST, () => log(`adb-bridge relay listening on ${HOST}:${PORT}`));

let lanServer = null;
if (LAN_PORT && fs.existsSync(LAN_CERT) && fs.existsSync(LAN_KEY)) {
  lanServer = https.createServer({ cert: fs.readFileSync(LAN_CERT), key: fs.readFileSync(LAN_KEY) }, (req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 404);
    res.end(req.url === '/healthz' ? 'ok\n' : undefined);
  });
  lanServer.on('upgrade', (req, socket, head) => {
    socket.setNoDelay(true);
    onUpgrade(req, socket, head, true);
  });
  lanServer.on('error', (e) => log(`LAN listener disabled: ${e.message}`));
  lanServer.listen(LAN_PORT, LAN_HOST, () => log(`LAN TLS listener on ${LAN_HOST}:${LAN_PORT}`));
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    lanServer?.close();
    server.close(() => process.exit(0));
  });
}

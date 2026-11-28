'use strict';
// Hosted ADB Bridge: website + JSON API + multi-user end-to-end encrypted relay, one process.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const cfg = require('./config');
const db = require('./db');
const auth = require('./auth');
const relay = require('./relay');
const api = require('./api');

const PUBLIC = path.join(__dirname, '..', 'public');
const log = (...a) => console.log(new Date().toISOString(), ...a);

const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function clientIp(req) {
  const peer = req.socket.remoteAddress || '';
  if (cfg.TRUST_LOCAL_PROXY && LOCAL.has(peer)) {
    const fwd = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd.slice(0, 64);
  }
  return peer;
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',          // pairing codes live in /p/<code> URLs
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  ...(cfg.SECURE ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const PAGES = { '/': 'index.html', '/app': 'app.html', '/admin': 'app.html', '/set-password': 'set-password.html', '/rules': 'rules.html' };

function sendFile(res, file, status = 200) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': file.endsWith('.html') ? 'no-store' : 'public, max-age=300',
    });
    res.end(data);
  });
}

function sendJson(res, status, obj, cookies = []) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(cookies.length ? { 'set-cookie': cookies } : {}) });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new api.HttpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  const p = url.pathname;
  if (p === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok\n'); }

  if (p.startsWith('/api/')) {
    const cookies = [];
    const ctx = { req, method: req.method, path: p, ip: clientIp(req), body: {}, user: null, setCookie: (c) => cookies.push(c) };
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // CSRF: browsers can't send a cross-site JSON body without a preflight we never answer, and when an
        // Origin header is present it must be ours. App / CLI clients send no Origin.
        const origin = req.headers.origin;
        if (origin && origin !== cfg.ORIGIN) throw new api.HttpError(403, 'Bad origin');
        if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new api.HttpError(415, 'Send JSON');
        const raw = await readBody(req);
        try { ctx.body = raw ? JSON.parse(raw) : {}; } catch { throw new api.HttpError(400, 'Bad JSON'); }
        if (!ctx.body || typeof ctx.body !== 'object' || Array.isArray(ctx.body)) throw new api.HttpError(400, 'Bad JSON');
      }
      ctx.user = auth.sessionUser(req);
      const out = await api.dispatch(ctx);
      return sendJson(res, 200, out || {}, cookies);
    } catch (e) {
      if (e instanceof api.HttpError) return sendJson(res, e.status, { error: e.message }, cookies);
      log('api error', p, e && e.stack);
      return sendJson(res, 500, { error: 'Server error' }, cookies);
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  if (/^\/p\/[0-9A-Za-z-]{4,20}$/.test(p)) return sendFile(res, path.join(PUBLIC, 'pair.html'));
  if (PAGES[p]) return sendFile(res, path.join(PUBLIC, PAGES[p]));
  if (/^\/[a-z0-9-]+\.(js|css|svg|png|ico|txt)$/.test(p)) return sendFile(res, path.join(PUBLIC, p.slice(1)));
  return sendFile(res, path.join(PUBLIC, '404.html'), 404);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log('request error', e && e.stack);
    try { if (!res.headersSent) { res.writeHead(500); } res.end(); } catch { /* ignore */ }
  });
});
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  try { relay.handleUpgrade(req, socket, head, clientIp(req)); } catch (e) { log('upgrade error', e && e.message); socket.destroy(); }
});
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;

process.on('uncaughtException', (e) => log('uncaught', e && e.stack));
process.on('unhandledRejection', (e) => log('unhandled', e && (e.stack || e)));

function housekeeping() {
  try { db.cleanup(); db.backup(); } catch (e) { log('housekeeping', e.message); }
}
housekeeping();
setInterval(housekeeping, 36e5).unref();

server.listen(cfg.PORT, cfg.HOST, () => log(`hosted adb-bridge on ${cfg.HOST}:${cfg.PORT} (${cfg.PUBLIC_URL})`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    relay.flushUsage();
    for (const ws of relay.wss.clients) ws.terminate();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

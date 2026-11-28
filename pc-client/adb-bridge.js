#!/usr/bin/env node
'use strict';
// PC side of adb-bridge: listens on 127.0.0.1:<port> and tunnels each TCP
// connection to the phone through the relay. Then: adb connect 127.0.0.1:<port>
//
// Config (later sources win): config.json next to this script, env vars
// ADB_RELAY_URL / ADB_RELAY_TOKEN / ADB_RELAY_DEVICE, then CLI flags:
//   --relay ws://127.0.0.1:8787 --token <secret> --device phone --port 15555
//   --adb <path to adb>  --no-auto-connect  --config <file>
//
// Hosted mode (config written by `adb-bridge pair`): config.e2e = { priv, pub, peer, strict } turns on
// end-to-end encryption (see e2e.js); the relay then only ever sees ciphertext.

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { WebSocket, createWebSocketStream } = require('ws');
const e2e = require('./e2e');

const ci = process.argv.indexOf('--config');
const CONFIG_FILE = ci > 0 ? path.resolve(process.argv[ci + 1]) : path.join(__dirname, 'config.json');
if (ci > 0) process.argv.splice(ci, 2);
const cfg = { relay: 'ws://127.0.0.1:8787', token: '', device: 'phone', port: 15555, adb: 'adb', autoConnect: true };
try {
  Object.assign(cfg, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
} catch (e) {
  if (e.code !== 'ENOENT') { console.error(`${CONFIG_FILE}: ${e.message}`); process.exit(1); }
}
if (process.env.ADB_RELAY_URL) cfg.relay = process.env.ADB_RELAY_URL;
if (process.env.ADB_RELAY_TOKEN) cfg.token = process.env.ADB_RELAY_TOKEN;
if (process.env.ADB_RELAY_DEVICE) cfg.device = process.env.ADB_RELAY_DEVICE;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--no-auto-connect') cfg.autoConnect = false;
  else if (['--relay', '--token', '--device', '--port', '--adb'].includes(a)) cfg[a.slice(2)] = argv[++i];
  else { console.error(`unknown argument: ${a}`); process.exit(1); }
}
cfg.port = Number(cfg.port);
cfg.relay = String(cfg.relay).replace(/\/+$/, '');
if (!cfg.token) { console.error('No relay token: set it in config.json, ADB_RELAY_TOKEN or --token'); process.exit(1); }

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const serial = `127.0.0.1:${cfg.port}`;
let lastProblem = '';

// Pins the phone's static key (trust on first use). A changed key means the phone was re-paired, or the
// server is trying to swap keys: warn loudly, and refuse when config.e2e.strict is set.
function checkPeer(peer) {
  if (!e2e.validPublic(peer)) throw new Error('relay sent no valid phone key');
  if (cfg.e2e.peer === peer) return;
  const code = e2e.safetyCode(cfg.e2e.pub, peer);
  if (cfg.e2e.peer && cfg.e2e.strict) throw new Error(`phone key changed (new safety code ${code}); re-pair or remove "strict"`);
  log(cfg.e2e.peer ? `WARNING: the phone's key changed (re-paired?). New safety code: ${code}` : `phone key pinned. Safety code: ${code}`);
  cfg.e2e.peer = peer;
  try {
    const onDisk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    onDisk.e2e = { ...onDisk.e2e, peer };
    fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(onDisk, null, 4)}\n`, { mode: 0o600 });
  } catch (e) { log(`could not save the pinned key: ${e.message}`); }
}

// Encrypted tunnel for one adb TCP connection (hosted mode).
function e2eTunnel(sock, ws) {
  const HIGH = 1 << 20;
  let state = 'hello';  // hello -> peerHello -> confirm -> open
  let hs = null;
  let cipher = null;
  sock.pause();         // adb's first bytes wait in the socket until the tunnel is verified
  const fail = (why) => {
    if (why !== lastProblem) { log(`e2e: ${why}`); lastProblem = why; }
    ws.terminate();
    sock.destroy();
  };
  ws.on('message', (data, isBinary) => {
    try {
      if (state === 'hello') {
        if (isBinary) return fail('relay did not announce end-to-end encryption');
        const m = JSON.parse(data.toString());
        if (m.type !== 'hello' || m.e2e !== true) return fail('unexpected relay greeting');
        checkPeer(m.peer);
        hs = e2e.handshake('pc', cfg.e2e.priv, cfg.e2e.peer);
        ws.send(hs.hello, { binary: true });
        state = 'peerHello';
      } else if (!isBinary) {
        return fail('unexpected text frame');
      } else if (state === 'peerHello') {
        cipher = hs.finish(data);
        ws.send(cipher.encrypt(e2e.CONFIRM), { binary: true });
        state = 'confirm';
      } else if (state === 'confirm') {
        if (!cipher.decrypt(data).equals(e2e.CONFIRM)) return fail('key confirmation failed');
        state = 'open';
        lastProblem = '';
        sock.on('data', (chunk) => {
          ws.send(cipher.encrypt(chunk), { binary: true }, () => { if (ws.bufferedAmount < HIGH / 2) sock.resume(); });
          if (ws.bufferedAmount >= HIGH) sock.pause();
        });
        sock.resume();
      } else if (!sock.write(cipher.decrypt(data))) {
        ws.pause();
        sock.once('drain', () => ws.resume());
      }
    } catch (e) {
      fail(state === 'confirm' ? 'the phone could not prove its key (wrong phone, or someone in the middle)' : e.message);
    }
  });
}

const server = net.createServer((sock) => {
  sock.setNoDelay(true);
  const ws = new WebSocket(`${cfg.relay}/pc?device=${encodeURIComponent(cfg.device)}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
    perMessageDeflate: false,
    handshakeTimeout: 15_000,
  });
  if (cfg.e2e) {
    e2eTunnel(sock, ws);
    ws.on('close', (code, reason) => {
      const why = reason.toString();
      if (code >= 4000 && why !== lastProblem) { log(`relay: ${why}`); lastProblem = why; }
      sock.destroy();
    });
    ws.on('error', (e) => {
      if (e.message !== lastProblem) { log(`relay error: ${e.message}`); lastProblem = e.message; }
      sock.destroy();
    });
    sock.on('error', () => ws.terminate());
    sock.on('close', () => { if (ws.readyState <= WebSocket.OPEN) ws.close(); });
    return;
  }
  const wsStream = createWebSocketStream(ws);
  sock.pipe(wsStream).pipe(sock);

  ws.on('open', () => { lastProblem = ''; });
  ws.on('close', (code, reason) => {
    const why = reason.toString();
    if (code >= 4000 && why !== lastProblem) { log(`relay: ${why}`); lastProblem = why; }
    sock.destroy();
  });
  wsStream.on('error', (e) => {
    if (e.message !== lastProblem) { log(`relay error: ${e.message}`); lastProblem = e.message; }
    sock.destroy();
  });
  sock.on('error', () => ws.terminate());
  sock.on('close', () => { if (ws.readyState <= WebSocket.OPEN) ws.close(); });
});

server.on('error', (e) => { console.error(`cannot listen on ${serial}: ${e.message}`); process.exit(1); });
server.listen(cfg.port, '127.0.0.1', () => {
  log(`tunnel ready: ${serial} -> ${cfg.relay} (device "${cfg.name || cfg.device}"${cfg.e2e ? ', end-to-end encrypted' : ''})`);
  if (cfg.e2e?.peer) log(`safety code: ${e2e.safetyCode(cfg.e2e.pub, cfg.e2e.peer)} (compare with the phone app)`);
  if (cfg.autoConnect) keepConnected();
  else log(`run: adb connect ${serial}`);
});

function adb(args) {
  return new Promise((resolve) =>
    execFile(cfg.adb, args, { timeout: 20_000, windowsHide: true }, (err, stdout, stderr) =>
      resolve(`${stdout || ''}${stderr || ''}`.trim() || (err ? err.message : ''))));
}

// Keeps `adb devices` showing the phone: reconnects whenever it drops.
let lastState = '';
async function keepConnected() {
  const out = await adb(['devices']);
  const line = out.split(/\r?\n/).find((l) => l.startsWith(`${serial}\t`));
  let state = line ? line.split('\t')[1] : 'disconnected';
  if (state === 'offline') await adb(['disconnect', serial]);
  if (state !== 'device' && state !== 'unauthorized') {
    const res = await adb(['connect', serial]);
    if (/connected to/.test(res)) state = 'connecting';
  }
  if (state !== lastState) {
    if (state === 'device') log(`adb: ${serial} connected`);
    else if (state === 'unauthorized') log('adb: accept the "Allow USB debugging?" prompt on the phone');
    else if (lastState === 'device') log('adb: connection lost, retrying...');
    lastState = state;
  }
  setTimeout(keepConnected, state === 'device' ? 10_000 : 4_000);
}

process.on('SIGINT', async () => {
  if (cfg.autoConnect) await adb(['disconnect', serial]);
  process.exit(0);
});

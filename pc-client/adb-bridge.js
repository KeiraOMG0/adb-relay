#!/usr/bin/env node
'use strict';
// PC side of adb-bridge: listens on 127.0.0.1:<port> and tunnels each TCP
// connection to the phone through the relay. Then: adb connect 127.0.0.1:<port>
//
// Config (later sources win): config.json next to this script, env vars
// ADB_RELAY_URL / ADB_RELAY_TOKEN / ADB_RELAY_DEVICE, then CLI flags:
//   --relay ws://127.0.0.1:8787 --token <secret> --device phone --port 15555
//   --adb <path to adb>  --no-auto-connect

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { WebSocket, createWebSocketStream } = require('ws');

const cfg = { relay: 'ws://127.0.0.1:8787', token: '', device: 'phone', port: 15555, adb: 'adb', autoConnect: true };
try {
  Object.assign(cfg, JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')));
} catch (e) {
  if (e.code !== 'ENOENT') { console.error(`config.json: ${e.message}`); process.exit(1); }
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

const server = net.createServer((sock) => {
  sock.setNoDelay(true);
  const ws = new WebSocket(`${cfg.relay}/pc?device=${encodeURIComponent(cfg.device)}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
    perMessageDeflate: false,
    handshakeTimeout: 15_000,
  });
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
  log(`tunnel ready: ${serial} -> ${cfg.relay} (device "${cfg.device}")`);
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

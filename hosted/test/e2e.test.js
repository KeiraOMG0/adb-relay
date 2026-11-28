// npm test (in hosted/). End-to-end test of the hosted service: real server + real PC client + a simulated phone app (Node port
// of the app's protocol) + a TCP echo server standing in for adbd.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const REPO = path.resolve(__dirname, '..', '..');
const WebSocket = require(`${REPO}/hosted/node_modules/ws`);
const e2e = require(`${REPO}/pc-client/e2e.js`);

const PORT = 18797, PC_PORT = 18555;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-'));
const CLIENT = path.join(TMP, 'client');
fs.cpSync(`${REPO}/bin`, path.join(CLIENT, 'bin'), { recursive: true });
fs.cpSync(`${REPO}/pc-client`, path.join(CLIENT, 'pc-client'), { recursive: true, filter: (s) => !s.endsWith('config.json') });
const env = { ...process.env, PORT: String(PORT), DATA_DIR: path.join(TMP, 'data'), PUBLIC_URL: BASE };
const procs = [];
let fails = 0;
const ok = (name, cond, extra = '') => { if (!cond) fails++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, p, body, cookie, headers = {}) {
  const r = await fetch(BASE + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const set = r.headers.get('set-cookie');
  return { status: r.status, body: await r.json().catch(() => ({})), cookie: set ? set.split(';')[0] : null };
}

function fakePhone(token, priv, getPeer) {
  // echo "adbd"
  const echo = net.createServer((s) => { s.on('error', () => {}); s.pipe(s); }).listen(0);
  const port = () => echo.address().port;
  const headers = { Authorization: `Bearer ${token}` };
  const control = new WebSocket(`ws://127.0.0.1:${PORT}/phone/control?device=x`, { headers });
  const state = { control, echo, opened: 0, lastClose: null };
  control.on('message', (m) => {
    const msg = JSON.parse(m.toString());
    if (msg.type !== 'open') return;
    state.opened++;
    state.lastPeer = msg.peer;
    const sock = net.connect(port(), '127.0.0.1');
    sock.on('error', () => {});
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/phone/data?id=${msg.id}`, { headers });
    const hs = e2e.handshake('phone', priv, msg.peer);
    let st = 'peerHello', cipher;
    sock.pause();
    ws.on('error', () => {});
    ws.on('open', () => ws.send(hs.hello));
    ws.on('message', (d) => {
      if (st === 'peerHello') { cipher = hs.finish(d); ws.send(cipher.encrypt(e2e.CONFIRM)); st = 'confirm'; return; }
      if (st === 'confirm') {
        let okConfirm = false;
        try { okConfirm = cipher.decrypt(d).equals(e2e.CONFIRM); } catch { state.confirmFailed = true; }
        if (!okConfirm) { ws.close(); sock.destroy(); return; }
        st = 'open';
        sock.on('data', (c) => ws.send(cipher.encrypt(c)));
        sock.resume();
        return;
      }
      state.sawCiphertext = (state.sawCiphertext || 0) + 1;
      sock.write(cipher.decrypt(d));
    });
    ws.on('close', (code, reason) => { state.lastClose = `${code} ${reason}`; sock.destroy(); });
    sock.on('close', () => ws.close());
  });
  control.on('close', (c, r) => { state.controlClosed = `${c} ${r}`; });
  return new Promise((resolve) => control.on('open', () => resolve(state)));
}

async function roundTrip(bytes, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const data = crypto.randomBytes(bytes);
    const got = [];
    let n = 0;
    const t0 = Date.now();
    const s = net.connect(PC_PORT, '127.0.0.1', () => s.write(data));
    s.on('error', () => {});
    s.on('data', (c) => { got.push(c); n += c.length; if (n >= bytes) { s.destroy(); resolve({ ok: Buffer.concat(got).equals(data), ms: Date.now() - t0 }); } });
    s.on('close', () => resolve({ ok: n >= bytes && Buffer.concat(got).equals(data), ms: Date.now() - t0, n }));
    setTimeout(() => { s.destroy(); resolve({ ok: false, ms: timeoutMs, n }); }, timeoutMs);
  });
}

(async () => {
  try {
    const srv = spawn(process.execPath, [`${REPO}/hosted/src/server.js`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(srv);
    let srvLog = '';
    srv.stdout.on('data', (d) => { srvLog += d; }); srv.stderr.on('data', (d) => { srvLog += d; });
    for (let i = 0; i < 50 && !(await fetch(`${BASE}/healthz`).then((r) => r.ok, () => false)); i++) await sleep(100);

    // owner bootstrap through the CLI + set-password link
    const out = execFileSync(process.execPath, [`${REPO}/hosted/src/admin-cli.js`, 'create-owner', 'owner'], { env, encoding: 'utf8' });
    const link = out.trim().split('\n').pop();
    const token = link.split('#')[1];
    ok('owner link printed', /\/set-password#/.test(link));
    ok('link lookup', (await req('GET', `/api/link/${token}`)).body.username === 'owner');
    ok('short password refused', (await req('POST', '/api/set-password', { token, password: 'short' })).status === 400);
    const sp = await req('POST', '/api/set-password', { token, password: 'owner-password-123' });
    ok('owner sets password', sp.status === 200 && !!sp.cookie);
    ok('link is single-use', (await req('POST', '/api/set-password', { token, password: 'another-password-1' })).status === 404);
    const owner = (await req('POST', '/api/login', { username: 'owner', password: 'owner-password-123' })).cookie;
    ok('owner login', !!owner);
    ok('wrong password', (await req('POST', '/api/login', { username: 'owner', password: 'nope-nope-nope' })).status === 401);

    // signup -> pending -> approve
    const su = await req('POST', '/api/signup', { username: 'alice', password: 'alice-password-1', note: 'friend', agree: true });
    ok('signup pending', su.status === 200 && su.body.status === 'pending');
    const alice = su.cookie;
    ok('pending user blocked', (await req('POST', '/api/devices', { name: 'x' }, alice)).status === 403);
    ok('needs agree', (await req('POST', '/api/signup', { username: 'bob', password: 'bob-password-12' })).status === 400);
    ok('csrf: foreign origin refused', (await req('POST', '/api/logout', {}, alice, { origin: 'https://evil.example' })).status === 403);
    ok('csrf: form post refused', (await fetch(`${BASE}/api/logout`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: alice }, body: 'a=1' })).status === 415);
    ok('non-admin blocked from admin', (await req('GET', '/api/admin/overview', null, alice)).status === 403);
    const ov = await req('GET', '/api/admin/overview', null, owner);
    const aliceId = ov.body.users.find((u) => u.username === 'alice').id;
    ok('approve', (await req('POST', `/api/admin/users/${aliceId}`, { status: 'active' }, owner)).status === 200);
    ok('admin cannot touch owner', (await req('POST', `/api/admin/users/${ov.body.users.find((u) => u.username === 'owner').id}`, { status: 'disabled' }, owner)).status === 400);

    // device + pairing
    const dv = await req('POST', '/api/devices', { name: 'Test phone' }, alice);
    ok('create device', dv.status === 200 && /svg/.test(dv.body.pairing.phone.qr));
    const { phone, pc } = dv.body.pairing;
    const phoneKeys = e2e.generateStatic();
    ok('pair with wrong kind refused', (await req('POST', '/api/pair', { code: phone.code, kind: 'pc', publicKey: phoneKeys.pub })).status === 404);
    ok('pair with bad key refused', (await req('POST', '/api/pair', { code: phone.code, kind: 'phone', publicKey: 'AAAA' })).status === 400);
    const pp = await req('POST', '/api/pair', { code: phone.code.toLowerCase().replace('-', ' '), kind: 'phone', publicKey: phoneKeys.pub });
    ok('phone pairs (code normalised)', pp.status === 200 && pp.body.token.startsWith('ph_') && pp.body.peer === null);
    ok('phone code single-use', (await req('POST', '/api/pair', { code: phone.code, kind: 'phone', publicKey: phoneKeys.pub })).status === 404);

    const pairOut = execFileSync(process.execPath, [path.join(CLIENT, 'bin/adb-bridge.js'), 'pair', pc.code, '--server', BASE, '--port', String(PC_PORT)], { encoding: 'utf8' });
    const code = (/Safety code: (\d{5} \d{5})/.exec(pairOut) || [])[1];
    ok('pc pairs via CLI, shows safety code', !!code, code);
    const conf = JSON.parse(fs.readFileSync(path.join(CLIENT, 'pc-client/config.json'), 'utf8'));
    ok('safety code matches both sides', code === e2e.safetyCode(conf.e2e.pub, phoneKeys.pub));
    const devs = await req('GET', '/api/devices', null, alice);
    ok('dashboard safety code matches', devs.body.devices[0].safetyCode === code);

    // bump speed for the throughput test
    await req('POST', '/api/admin/settings', { rateKBps: 1048576 }, owner);

    const ph = await fakePhone(pp.body.token, phoneKeys.priv);
    await sleep(200);
    ok('phone online', (await req('GET', '/api/devices', null, alice)).body.devices[0].online === true);
    const cli = spawn(process.execPath, [path.join(CLIENT, 'pc-client/adb-bridge.js'), '--no-auto-connect'], { stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(cli);
    let cliLog = '';
    cli.stdout.on('data', (d) => { cliLog += d; }); cli.stderr.on('data', (d) => { cliLog += d; });
    await sleep(800);

    const r1 = await roundTrip(1024);
    ok('1 KB round trip through e2e tunnel', r1.ok, `${r1.ms} ms`);
    const r2 = await roundTrip(8 << 20);
    ok('8 MB round trip intact', r2.ok, `${r2.ms} ms, ${((16 / (r2.ms / 1000))).toFixed(1)} MB/s both ways`);
    ok('phone got the PC key from the relay', ph.lastPeer === conf.e2e.pub);

    const st = execFileSync(process.execPath, [path.join(CLIENT, 'bin/adb-bridge.js'), 'status'], { encoding: 'utf8' });
    ok('adb-bridge status (hosted)', /online/.test(st) && st.includes(code), st.split('\n')[1]);

    // rate limit: 256 KB/s -> 1 MB echo (2 MB charged) should take ~>6 s
    await req('POST', '/api/admin/settings', { rateKBps: 256 }, owner);
    const r3 = await roundTrip(1 << 20, 30000);
    ok('rate limit applies', r3.ok && r3.ms > 5000, `${r3.ms} ms for 1 MB echo at 256 KB/s`);
    await req('POST', '/api/admin/settings', { rateKBps: 1048576 }, owner);

    // daily quota
    await req('POST', `/api/admin/users/${aliceId}`, { limits: { dailyMB: 20 } }, owner);
    const r4 = await roundTrip(4 << 20, 15000);
    ok('daily quota cuts the stream', !r4.ok, `${ph.lastClose}`);
    await req('POST', `/api/admin/users/${aliceId}`, { limits: { dailyMB: '' } }, owner);

    // wrong keys / revocation
    const bad = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${PORT}/pc`, { headers: { Authorization: 'Bearer pc_invalidinvalidinvalidinvalid' } });
      w.on('unexpected-response', (_q, r) => resolve(r.statusCode)); w.on('open', () => resolve('open'));
    });
    ok('unknown key -> 401', bad === 401);

    // phone re-pair -> PC warns about a changed key
    const rp = await req('POST', `/api/devices/${devs.body.devices[0].id}/pair`, {}, alice);
    const k2 = e2e.generateStatic();
    const pp2 = await req('POST', '/api/pair', { code: rp.body.pairing.phone.code, kind: 'phone', publicKey: k2.pub });
    await sleep(300);
    ok('re-pair kicks old phone connection', /4001/.test(ph.controlClosed || ''), ph.controlClosed);
    const ph2 = await fakePhone(pp2.body.token, k2.priv);
    await sleep(200);
    const r5 = await roundTrip(1000);
    ok('works after phone re-pair (TOFU update)', r5.ok);
    ok('PC client warned about the key change', /key changed/.test(cliLog));

    // impostor phone: right token but a different static key than the one registered -> confirm fails
    const rp3 = await req('POST', `/api/devices/${devs.body.devices[0].id}/pair`, {}, alice);
    const k3 = e2e.generateStatic(), k3fake = e2e.generateStatic();
    const pp3 = await req('POST', '/api/pair', { code: rp3.body.pairing.phone.code, kind: 'phone', publicKey: k3.pub });
    await sleep(300);
    const imp = await fakePhone(pp3.body.token, k3fake.priv);  // holds the token but not the registered key
    await sleep(200);
    // the PC pins k2 (strict off) -> it will accept k3 as the new key, but the impostor can't prove k3
    const r6 = await roundTrip(1000, 4000);
    ok('impostor without the private key gets nothing', !r6.ok);
    ok('client logged the failed proof', /could not prove its key|bad|failed/.test(cliLog));

    // disable user -> kicked within 30 s check or immediately via API
    await req('POST', `/api/admin/users/${aliceId}`, { status: 'disabled' }, owner);
    await sleep(300);
    ok('disabling a user kicks the phone', /4001/.test(imp.controlClosed || ''), imp.controlClosed);
    ok('disabled user session gone', (await req('GET', '/api/me', null, alice)).status === 401);

    // pages + headers
    const page = await fetch(`${BASE}/`);
    ok('index served with CSP', page.status === 200 && /default-src 'self'/.test(page.headers.get('content-security-policy')));
    ok('pair page', (await fetch(`${BASE}/p/ABCDE-FGHJK`)).status === 200);
    ok('404 page', (await fetch(`${BASE}/nope`)).status === 404);
    ok('bad url does not crash', (await fetch(`${BASE}/healthz`)).ok);
    const raw = await new Promise((resolve) => { const s = net.connect(PORT, '127.0.0.1', () => s.write('GET //// HTTP/1.1\r\nHost: x\r\n\r\n')); s.on('data', (d) => { resolve(d.toString().split('\r\n')[0]); s.destroy(); }); });
    ok('//// does not crash the server', (await fetch(`${BASE}/healthz`)).ok, raw);
    ok('audit log has entries', (await req('GET', '/api/admin/audit', null, owner)).body.entries.length > 5);
    ok('backup written', fs.readdirSync(path.join(TMP, 'data', 'backups')).length === 1);
    ok('no server errors logged', !/api error|uncaught|unhandled/.test(srvLog), srvLog.split('\n').filter((l) => /error|uncaught/.test(l)).slice(0, 2).join(' | '));
    for (const p of [ph, ph2]) { p.control.close(); p.echo.close(); }
  } catch (e) {
    fails++; console.log('FAIL  exception', e.stack);
  } finally {
    for (const p of procs) p.kill();
    await sleep(300);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* windows locks */ }
    console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
    process.exit(fails ? 1 : 0);
  }
})();

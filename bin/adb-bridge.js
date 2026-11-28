#!/usr/bin/env node
'use strict';
// adb-bridge: manage the ADB relay tunnel from any terminal.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, execSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const APK = path.join(ROOT, 'adb-bridge.apk');
const PKG = 'xyz.idlesys.adbbridge';
const SETUP_PATH = '/data/local/tmp/adbbridge-setup.json';
const PM2_APPS = ['adb-relay', 'adb-client'];
const CONFIG = path.join(ROOT, 'pc-client', 'config.json');
const TOKEN_FILE = path.join(ROOT, 'relay', 'token.txt');

const DEFAULT_SERVER = 'https://bridge.idlesys.xyz';

// `init` and `pair` run before a config exists; everything else needs one.
if (process.argv[2] === 'init') { init(process.argv.slice(3)); process.exit(process.exitCode || 0); }
if (process.argv[2] === 'pair') {
  pair(process.argv.slice(3)).then(() => process.exit(0), (e) => { console.error(`error: ${e.message}`); process.exit(1); });
  return; // eslint-disable-line no-unreachable -- CommonJS: stop here, the rest is for the other commands
}
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
} catch (e) {
  console.error(e.code === 'ENOENT' ? 'No pc-client/config.json yet: run  adb-bridge init  first.' : `pc-client/config.json: ${e.message}`);
  process.exit(1);
}
cfg.port = Number(cfg.port || 15555);
const serial = `127.0.0.1:${cfg.port}`;
const RELAY_LOCAL = String(cfg.relay || 'ws://127.0.0.1:8787').replace(/^ws/, 'http').replace(/\/+$/, '');
// cfg.relay is what the PC client dials (the local relay); the phone gets the public
// URL plus, optionally, the LAN listener and the pin of its self-signed certificate.
const PUBLIC_RELAY = cfg.publicRelay || '';
const LAN_CERT = path.join(ROOT, 'relay', 'lan-cert.pem');
function lanPin() {
  const pem = tryRun(() => fs.readFileSync(LAN_CERT, 'utf8'));
  return pem ? crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('hex') : '';
}

function adb(args, opts = {}) {
  return execFileSync('adb', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, ...opts }).trim();
}
function tryRun(fn) {
  try { return fn(); } catch (e) { return null; }
}
function adbDevices() {
  return adb(['devices']).split(/\r?\n/).slice(1).filter(Boolean).map((l) => {
    const [id, state] = l.split('\t');
    return { id, state };
  });
}

// Pairs this PC with a phone on a hosted ADB Bridge account (code from the website's dashboard).
async function pair(args) {
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const code = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  if (!code) throw new Error('usage: adb-bridge pair <CODE> [--server URL] [--port 15555]');
  const e2e = require(path.join(ROOT, 'pc-client', 'e2e.js'));
  const old = tryRun(() => JSON.parse(fs.readFileSync(CONFIG, 'utf8')));
  const server = String(flag('--server') || old?.hosted?.server || DEFAULT_SERVER).replace(/\/+$/, '');
  const port = Number(flag('--port') || old?.port || 15555);
  const keys = e2e.generateStatic();
  const res = await fetch(`${server}/api/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, kind: 'pc', publicKey: keys.pub }),
  });
  const r = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(r.error || `server answered ${res.status}`);
  if (old && !old.hosted) {
    fs.copyFileSync(CONFIG, path.join(ROOT, 'pc-client', 'config.selfhost.json'));
    console.log('saved your previous (self-hosted) config as pc-client/config.selfhost.json');
  }
  const conf = {
    relay: r.relay, token: r.token, device: r.device, name: r.name, port,
    hosted: { server: r.server || server },
    e2e: { priv: keys.priv, pub: keys.pub, peer: r.peer || '' },
  };
  fs.writeFileSync(CONFIG, `${JSON.stringify(conf, null, 4)}\n`, { mode: 0o600 });
  console.log(`Paired with "${r.name}" on ${conf.hosted.server}.`);
  console.log(r.peer
    ? `Safety code: ${e2e.safetyCode(keys.pub, r.peer)}  (must match the code in the phone app)`
    : 'The phone is not paired yet: pair it in the app, then the safety code appears in `adb-bridge status`.');
  console.log(`\nStart (or restart) the client and leave it running:\n  node pc-client/adb-bridge.js        (or: pm2 restart adb-client)\nThen: adb -s 127.0.0.1:${port} shell`);
}

async function hostedStatus() {
  const e2e = require(path.join(ROOT, 'pc-client', 'e2e.js'));
  const res = await fetch(`${cfg.hosted.server}/api/client/status`, { headers: { Authorization: `Bearer ${cfg.token}` } })
    .then(async (x) => ({ code: x.status, body: await x.json().catch(() => ({})) }), (e) => ({ code: 0, body: { error: e.cause?.code || e.message } }));
  const st = res.body;
  console.log('server'.padEnd(24) + `${cfg.hosted.server} ${res.code === 200 ? '(reachable)' : `NOT OK: ${st.error || res.code}`}`);
  if (res.code === 200) {
    console.log(`phone "${st.device}"`.padEnd(24) + (st.online ? `online${st.streams ? `, ${st.streams} adb connection(s)` : ''}` : st.phonePaired ? 'offline (app stopped or no internet?)' : 'not paired yet (pair it in the app)'));
    console.log('data today'.padEnd(24) + `${(st.usageToday / 1048576).toFixed(1)} MB of ${st.limits.dailyMB} MB, speed limit ${st.limits.rateKBps} KB/s`);
    const peer = cfg.e2e.peer || st.peer;
    if (peer) {
      console.log('safety code'.padEnd(24) + `${e2e.safetyCode(cfg.e2e.pub, peer)}  (compare with the phone app)`);
      if (cfg.e2e.peer && st.peer && st.peer !== cfg.e2e.peer) console.log(''.padEnd(24) + 'WARNING: the server reports a different phone key than the pinned one (phone re-paired?)');
    }
  }
  const pm2 = tryRun(() => JSON.parse(execSync('pm2 jlist', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })));
  const p = pm2?.find((x) => x.name === 'adb-client');
  if (p) console.log('pm2 adb-client'.padEnd(24) + `${p.pm2_env.status} (restarts: ${p.pm2_env.restart_time})`);
  const dev = tryRun(adbDevices)?.find((d) => d.id === serial);
  console.log(`adb ${serial}`.padEnd(24) + (dev ? dev.state : 'not connected (is the client running?)'));
}

async function status() {
  if (cfg.hosted) return hostedStatus();
  const health = await fetch(`${RELAY_LOCAL}/healthz`).then((r) => r.ok, () => false);
  console.log(`relay ${RELAY_LOCAL.replace(/^https?:\/\//, '')}`.padEnd(24) + (health ? 'running' : 'NOT RUNNING  -> adb-bridge restart'));
  if (health) {
    const st = await fetch(`${RELAY_LOCAL}/status`, { headers: { Authorization: `Bearer ${cfg.token}` } })
      .then((r) => r.json(), () => null);
    const phone = st?.phones.find((p) => p.device === cfg.device);
    console.log(`phone "${cfg.device}"`.padEnd(24) + (phone
      ? `online since ${new Date(phone.since).toLocaleString()} (from ${phone.ip})`
      : 'offline (is the app started and the phone on the internet?)'));
  }
  if (!cfg.publicRelay) { console.log('public relay'.padEnd(24) + 'not configured (publicRelay in config.json)'); } else {
  const pub = await fetch(`${PUBLIC_RELAY.replace(/^ws/, 'http')}/healthz`).then((r) => r.status, (e) => e.cause?.code || e.message);
  console.log(`public ${PUBLIC_RELAY.replace(/^wss?:\/\//, '')}`.padEnd(24) + (pub === 200 ? 'reachable' : `NOT reachable (${pub}) -> is your tunnel / reverse proxy running?`));
  }
  const pm2 = tryRun(() => JSON.parse(execSync('pm2 jlist', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })));
  for (const name of PM2_APPS) {
    const p = pm2?.find((x) => x.name === name);
    console.log(`pm2 ${name}`.padEnd(24) + (p ? `${p.pm2_env.status} (restarts: ${p.pm2_env.restart_time})` : 'not registered'));
  }
  const dev = tryRun(adbDevices)?.find((d) => d.id === serial);
  console.log(`adb ${serial}`.padEnd(24) + (dev ? dev.state : 'not connected'));
}

function pickDevice(requested) {
  const devs = adbDevices().filter((d) => d.state === 'device');
  if (requested) {
    if (!devs.some((d) => d.id === requested)) throw new Error(`device ${requested} not connected`);
    return requested;
  }
  const others = devs.filter((d) => d.id !== serial);
  if (others.length === 1) return others[0].id;          // prefer USB / other link
  if (others.length === 0 && devs.length === 1) return devs[0].id; // only the bridge itself
  if (devs.length === 0) throw new Error('no device connected: plug the phone in over USB (with USB debugging on)');
  throw new Error(`several devices connected, pick one with -s:\n  ${devs.map((d) => d.id).join('\n  ')}`);
}

function installedVersion(dev) {
  const out = tryRun(() => adb(['-s', dev, 'shell', 'dumpsys', 'package', PKG])) || '';
  const m = /versionCode=(\d+)/.exec(out);
  return m ? Number(m[1]) : 0;
}

function apkVersion() {
  // aapt is optional; fall back to "always reinstall" when it's missing.
  const sdk = process.env.ANDROID_HOME || path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk');
  const bt = tryRun(() => fs.readdirSync(path.join(sdk, 'build-tools')).sort().pop());
  const aapt = bt && path.join(sdk, 'build-tools', bt, process.platform === 'win32' ? 'aapt.exe' : 'aapt');
  const out = aapt && tryRun(() => execFileSync(aapt, ['dump', 'badging', APK], { encoding: 'utf8' }));
  const m = out && /versionCode='(\d+)'/.exec(out);
  return m ? Number(m[1]) : Infinity;
}

function init(args) {
  // Creates relay/token.txt and pc-client/config.json (from config.example.json) if they don't exist.
  const force = args.includes('--force');
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  let token = tryRun(() => fs.readFileSync(TOKEN_FILE, 'utf8').trim());
  if (!token || token.length < 24 || force) {
    token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
    console.log(`wrote ${path.relative(ROOT, TOKEN_FILE)} (new random relay token)`);
  } else console.log(`kept existing ${path.relative(ROOT, TOKEN_FILE)}`);
  if (fs.existsSync(CONFIG) && !force) {
    console.log('kept existing pc-client/config.json (use --force to rewrite it)');
  } else {
    const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'pc-client', 'config.example.json'), 'utf8'));
    c.token = token;
    if (flag('--public')) c.publicRelay = flag('--public');
    if (flag('--lan')) c.lanRelay = flag('--lan');
    if (flag('--device')) c.device = flag('--device');
    fs.writeFileSync(CONFIG, `${JSON.stringify(c, null, 4)}\n`, { mode: 0o600 });
    console.log('wrote pc-client/config.json');
  }
  console.log(`
Next:
  1. Edit pc-client/config.json: set "publicRelay" to the wss:// URL your relay is reachable at
     (e.g. through a Cloudflare tunnel or reverse proxy), and optionally "lanRelay" (see README).
  2. npm install in relay/ and pc-client/, then: pm2 start ecosystem.config.js && pm2 save
  3. Put the APK at adb-bridge.apk (build it with scripts/build-apk, or download it from Releases),
     plug the phone in over USB and run: adb-bridge setup`);
}

function setup(args) {
  if (cfg.hosted) throw new Error('this PC uses a hosted account: pair the phone from the website instead of `setup`');
  if (!fs.existsSync(APK)) throw new Error(`no ${path.relative(ROOT, APK)}: build it (scripts/build-apk.sh / .ps1) or download it from the GitHub Releases page`);
  if (!PUBLIC_RELAY) throw new Error('set "publicRelay" in pc-client/config.json first (the wss:// URL the phone dials)');
  const sIdx = args.indexOf('-s');
  const dev = pickDevice(sIdx >= 0 ? args[sIdx + 1] : undefined);
  console.log(`Setting up ADB Bridge on ${dev}`);

  const have = installedVersion(dev);
  const want = apkVersion();
  if (!args.includes('--no-install') && have < want) {
    if (dev === serial) console.log('  (updating over the bridge itself: it will drop for a few seconds and reconnect)');
    console.log(have ? `  updating app (v${have} -> v${want === Infinity ? '?' : want})...` : '  installing app...');
    if (dev !== serial) {
      console.log('  ' + adb(['-s', dev, 'install', '-r', APK]).split(/\r?\n/).pop());
    } else {
      // Replacing the app restarts it, which cuts the tunnel before adb gets the
      // install result, so verify by version once the bridge is back.
      // `adb install` streams through the tunnel and dies with it, so stage the APK and
      // let the phone install it detached, then restart the service.
      const tmpApk = '/data/local/tmp/adbbridge-update.apk';
      adb(['-s', dev, 'push', APK, tmpApk]);
      tryRun(() => adb(['-s', dev, 'shell',
        `nohup sh -c 'pm install -r ${tmpApk}; rm -f ${tmpApk}; sleep 1; ` +
        `am start-foreground-service -n ${PKG}/.BridgeService' >/dev/null 2>&1 &`]));
      console.log('  waiting for the bridge to come back...');
      waitForBridge();
      const now = installedVersion(dev);
      if (now < want) throw new Error(`update failed (phone still has v${now})`);
      console.log(`  updated to v${now}`);
    }
  } else {
    console.log(`  app already installed (v${have})`);
  }

  const settings = { relay: PUBLIC_RELAY, token: cfg.token, device: cfg.device, port: 5555, startOnBoot: true };
  const pin = cfg.lanRelay && lanPin();
  if (pin) Object.assign(settings, { lanRelay: cfg.lanRelay, lanPin: pin });
  else settings.lanRelay = '';
  const tmp = path.join(os.tmpdir(), `adbbridge-setup-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify(settings), { mode: 0o600 });
  try {
    adb(['-s', dev, 'push', tmp, SETUP_PATH]);
    adb(['-s', dev, 'shell', 'chmod', '600', SETUP_PATH]);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  adb(['-s', dev, 'shell', 'am', 'start', '-n', `${PKG}/.MainActivity`, '--ez', 'import', 'true']);
  console.log('  settings sent; the app imported them and started the bridge');
  console.log('\nIf this is the first install: open KernelSU manager -> Superuser -> allow "ADB Bridge",');
  console.log('then tap Start bridge in the app once. Check with: adb-bridge status');
}

function waitForBridge() {
  for (let i = 0; i < 30; i++) {
    execSync(process.platform === 'win32' ? 'ping -n 3 127.0.0.1 >nul' : 'sleep 2');
    tryRun(() => adb(['connect', serial]));
    if (tryRun(adbDevices)?.some((d) => d.id === serial && d.state === 'device')) return;
  }
  throw new Error('bridge did not come back after the update; check the app on the phone');
}

function pm2(cmd) {
  execSync(`pm2 ${cmd}`, { stdio: 'inherit' });
}

const HELP = `adb-bridge: ADB to your phone through ${PUBLIC_RELAY || '(no relay configured)'}${cfg.lanRelay ? ` (or ${cfg.lanRelay} on the LAN)` : ''}

  adb-bridge init          create relay/token.txt + pc-client/config.json (first run)
  adb-bridge pair CODE [--server URL]   pair this PC with a phone on a hosted account (no relay of your own)
  adb-bridge status        relay, tunnel, phone and adb connection state
  adb-bridge setup [-s ID] install/update the phone app and push settings to it (USB or bridge)
  adb-bridge restart       restart the relay + PC client (pm2)
  adb-bridge logs          recent relay + client logs
  adb-bridge connect       force "adb connect ${serial}"
  adb-bridge token         print the relay token

Normal use needs no command: just use adb (device ${serial}).`;

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    switch (cmd) {
      case 'status': await status(); break;
      case 'setup': setup(rest); break;
      case 'restart': pm2(`restart ${PM2_APPS.join(' ')}`); break;
      case 'logs': pm2(`logs ${PM2_APPS.join(' ')} --lines 40 --nostream`); break;
      case 'connect': console.log(adb(['connect', serial])); break;
      case 'token': console.log(cfg.token); break;
      default: console.log(HELP); if (cmd && cmd !== 'help' && cmd !== '-h' && cmd !== '--help') process.exitCode = 1;
    }
  } catch (e) {
    console.error(`error: ${(e.stderr || e.message).toString().trim()}`);
    process.exitCode = 1;
  }
})();

# ADB Bridge (adb-relay)

Reach a **rooted Android phone over ADB from anywhere**: home Wi-Fi, mobile data, behind CGNAT. No USB
cable and no Android *Wireless Debugging* pairing that drops and changes port. To `adb` the phone is just
another device:

```
$ adb devices
127.0.0.1:15555	device
```

Every adb feature works through it: `shell`, `push`/`pull`, `install`, `logcat`, `forward`/`reverse`,
`jdwp`, scrcpy-style tools.

> [!WARNING]
> This hands out **adb on your phone over the internet**, protected by a bearer token (plus adb's own
> RSA key check). On a rooted phone that is effectively root. Use a long random token, keep it secret,
> and only expose the relay over TLS (`wss://`). Read [Security](#security) before deploying.

## Two ways to use it

| | Hosted account | Self-hosted |
|---|---|---|
| What you run | The app on the phone + the PC client | The app, the PC client and your own relay with a public URL |
| Setup | Create an account at **[bridge.idlesys.xyz](https://bridge.idlesys.xyz)**, add a phone, scan a QR code, run one `pair` command | [Setup](#setup) below |
| Privacy | End-to-end encrypted: the hosted relay can't read your adb traffic | Your own relay; LAN fast path available |
| Limits | Per-phone speed and daily data limits; new accounts are approved by hand | None |

### Using a hosted account

1. Sign up at [bridge.idlesys.xyz](https://bridge.idlesys.xyz) and wait for approval.
2. **Add phone** in the dashboard. You get a QR code / phone code and a PC command.
3. On the rooted phone, install the app ([Releases](https://github.com/KeiraOMG0/adb-relay/releases)). Scan the QR code
   with the camera and tap *Open in ADB Bridge*, or type the code under *Pair with an account*. The app asks you to
   confirm, then starts the bridge.
4. On the PC (Node.js 22+ and adb installed):
   ```bash
   git clone https://github.com/KeiraOMG0/adb-relay.git && cd adb-relay/pc-client && npm ci && cd ..
   node bin/adb-bridge.js pair XXXXX-XXXXX          # the PC code from the dashboard
   node pc-client/adb-bridge.js                     # keep it running (or: pm2 start pc-client/adb-bridge.js --name adb-client)
   adb -s 127.0.0.1:15555 shell
   ```
5. Check that the **safety code** is the same in the app, in `node bin/adb-bridge.js status` and on the dashboard. If it
   matches, nobody in between (not even the server) can read or change your traffic.

## How it works

```
adb ──tcp──> pc-client 127.0.0.1:15555 ──ws──> relay :8787                      (your PC or a server)
                                                  ▲
     phone at home (optional): phone app ──wss, pinned self-signed cert──> relay LAN listener :8789
     phone anywhere:           phone app ──wss──> https://adb.example.com ──tunnel / reverse proxy──> relay :8787
                               phone app ──tcp──> adbd 127.0.0.1:5555 (on the phone, firewalled from the LAN)
```

Both the phone and the PC dial **out** to the relay, so the phone needs no open port or public IP.

1. The **phone app** (`android/`) uses root to make `adbd` listen on `127.0.0.1:5555`. It blocks that port
   from the network with iptables, exempts itself from Doze, and holds a control WebSocket to the relay.
   It reconnects on network changes with backoff.
2. The **PC client** (`pc-client/`) listens on `127.0.0.1:15555`. For every adb TCP connection it opens a
   WebSocket to the relay, and it keeps `adb connect 127.0.0.1:15555` alive.
3. The **relay** (`relay/`) tells the phone to open a matching data socket. The phone connects to adbd and
   the relay pipes the two WebSockets together, with backpressure. It never parses adb traffic; adb's own
   authentication still runs end to end.

If you set up the optional LAN listener, the phone uses it while at home (roughly half the latency) and
falls back to the public URL elsewhere. While on the public URL it re-checks the LAN every 60 s.

| Directory | What |
|---|---|
| `android/` | Phone app (`xyz.idlesys.adbbridge`), Kotlin + OkHttp, needs root (KernelSU / Magisk) |
| `relay/` | WebSocket relay, Node 18+ (`ws`); `adb-relay.service` systemd unit, `start-relay.ps1` for Windows |
| `pc-client/` | PC side, Node 18+ (`ws`) |
| `bin/` | `adb-bridge` management CLI (`adb-bridge.cmd` for Windows) |
| `scripts/` | `build-apk.sh` / `build-apk.ps1` |
| `hosted/` | Multi-user hosted service (website, accounts, end-to-end encrypted relay) |
| `ecosystem.config.js` | pm2 definitions for relay + client |

## Requirements

- **Phone**: Android 8+ (tested on a Pixel 8 Pro, Android 16), **rooted** (KernelSU or Magisk; the app runs
  `su`).
- **PC**: Node.js 18+, Android platform-tools (`adb`) on PATH, optionally [pm2](https://pm2.keymetrics.io/)
  to keep things running.
- A way for the phone to reach the relay from outside your network over **TLS**, e.g. a Cloudflare Tunnel,
  Tailscale Funnel, or nginx/Caddy with a real certificate. The public URL must have a certificate Android
  trusts (cleartext `ws://` is blocked by Android).

## Setup

### 1. Relay + PC client

```bash
git clone https://github.com/KeiraOMG0/adb-relay.git && cd adb-relay
(cd relay && npm ci) && (cd pc-client && npm ci)
node bin/adb-bridge.js init --public wss://adb.example.com    # creates relay/token.txt + pc-client/config.json
npm i -g pm2 && pm2 start ecosystem.config.js && pm2 save      # relay on 127.0.0.1:8787, client on :15555
```

Put `bin/` on your PATH to get the `adb-bridge` command (or run `node bin/adb-bridge.js`). Without pm2, run
`node relay/server.js` and `node pc-client/adb-bridge.js` yourself.

### 2. Expose the relay

Point your public hostname at `http://127.0.0.1:8787` (WebSockets must be allowed). With a Cloudflare Tunnel:

```yaml
# ~/.cloudflared/config.yml
ingress:
  - hostname: adb.example.com
    service: http://localhost:8787
  - service: http_status:404
```

Check it: `curl https://adb.example.com/healthz` should print `ok`.

The relay can also run on a separate Linux server (`relay/adb-relay.service`). Then set `"relay"` in
`pc-client/config.json` to the public `wss://` URL as well.

### 3. Optional: LAN fast path

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=adb-relay-lan" \
  -keyout relay/lan-key.pem -out relay/lan-cert.pem
```

Set `"lanRelay": "wss://<your PC's LAN IP>:8789"` in `pc-client/config.json`, allow TCP 8789 in your PC's
firewall for the local network, and restart the relay. `adb-bridge setup` sends the phone the
certificate's SHA-256 pin. The phone trusts exactly that certificate on the LAN path, so no CA is needed.
Regenerating the certificate means running `adb-bridge setup` again.

### 4. Phone

1. Get the APK: download `adb-bridge-<version>.apk` from
   [Releases](https://github.com/KeiraOMG0/adb-relay/releases) and save it as `adb-bridge.apk` in the
   repo root, or build it (see [Building](#building-the-apk)).
2. Enable USB debugging, plug the phone in and run `adb-bridge setup`. It installs the app, pushes the
   settings (relay URL, token, LAN pin) and starts the bridge, so there's nothing to type on the phone.
3. First install only: grant **ADB Bridge** root in your root manager (KernelSU → Superuser, or Magisk),
   then tap **Start bridge** once.
4. Unplug. On the first connection over the bridge, accept the *Allow USB debugging?* prompt.

`adb-bridge status` should now show everything green, and `adb devices` lists `127.0.0.1:15555`.

You can also type the settings into the app by hand: the relay URL, token, device name and optional LAN
URL + pin.

## Usage

Use adb normally with `-s 127.0.0.1:15555` (or `ANDROID_SERIAL=127.0.0.1:15555`).

```
adb-bridge init [--public URL] [--lan URL] [--device NAME] [--force]   first-run config + token (self-hosted)
adb-bridge pair CODE [--server URL] [--port N]                 pair this PC with a hosted account
adb-bridge status        relay, public URL, phone, pm2 and adb state
adb-bridge setup [-s ID] install/update the app on a phone (USB or over the bridge) and push settings
adb-bridge restart       restart relay + client (pm2)
adb-bridge logs          recent relay + client logs
adb-bridge connect       adb connect 127.0.0.1:15555
adb-bridge token         print the relay token
```

### Performance tips

Measured on a Pixel 8 Pro over home Wi-Fi with the LAN path: ~0.19 s per `adb shell` call, ~7 MB/s push,
~10 MB/s pull. Over a public tunnel it depends on the phone's connection (1–2 MB/s on poor mobile data).

- Batch commands into one call (`adb shell 'a; b; c'`, or `adb shell sh -s < script.sh`). Don't loop one
  adb call per item.
- For big files away from home, let the phone download them over HTTPS itself
  (`adb shell 'curl -C - -o /data/local/tmp/x.apk https://…'`), then `pm install` on the phone.
- Don't update the bridge app itself with `adb install` over the bridge: replacing the app cuts the tunnel
  mid-install. `adb-bridge setup` handles that case (it stages the APK and installs it detached).
- Git Bash on Windows rewrites `/data/...` arguments into Windows paths. Quote the remote command
  (`adb shell 'ls /data/local/tmp'`) or set `MSYS_NO_PATHCONV=1`.
- Latency spikes are usually Wi-Fi power save on the phone. The app has an opt-in *Wi-Fi low-latency mode*.

## Configuration

`pc-client/config.json` (created by `init`, see `config.example.json`):

| Key | Meaning |
|---|---|
| `relay` | URL the PC client dials, usually the local relay `ws://127.0.0.1:8787` |
| `port` | Local port the client listens on, and the adb serial (`127.0.0.1:<port>`). Default 15555, outside adb's emulator scan range 5555–5585 |
| `token` | Shared secret; must equal `relay/token.txt` |
| `device` | Name the phone registers as (several phones can share one relay, each with its own client + port) |
| `publicRelay` | `wss://` URL `setup` gives the phone |
| `lanRelay` | Optional `wss://<lan-ip>:8789` URL `setup` gives the phone, together with the cert pin |

The client also accepts env vars `ADB_RELAY_URL`, `ADB_RELAY_TOKEN`, `ADB_RELAY_DEVICE` and flags
`--relay --token --device --port --adb --no-auto-connect`.

Relay environment: `PORT` (8787), `HOST` (127.0.0.1), `LAN_PORT` (8789, `0` disables it), `LAN_HOST`
(0.0.0.0), `RELAY_TOKEN` or `RELAY_TOKEN_FILE` (default `relay/token.txt`, at least 24 characters).

Relay endpoints: `GET /healthz` (no auth), `GET /status` (Bearer: connected phones), and WebSockets
`/phone/control`, `/phone/data`, `/pc`. All WebSockets need `Authorization: Bearer <token>`.

## Security

- **The token is a root shell on your phone.** `init` generates 32 random bytes. Never commit
  `relay/token.txt` or `pc-client/config.json` (both are in `.gitignore`). If it leaks, run
  `adb-bridge init --force`, restart, then `adb-bridge setup`.
- Only expose the relay over TLS. The token travels in a header.
- adb's RSA key authorization still applies: an unknown PC must be accepted on the phone.
- adbd's TCP port is dropped by iptables for everything except loopback, so other devices on the LAN
  can't reach it directly.
- `adb-bridge setup` passes settings through `/data/local/tmp`. The app accepts that file only when it is
  owned by `shell` or `root` (not another app) and deletes it after import.
- Stopping the bridge in the app turns adbd's TCP port off again and removes the firewall rule.

## End-to-end encryption (hosted mode)

Hosted accounts always use end-to-end encryption between the app and the PC client, implemented twice with
the same test vectors: `pc-client/e2e.js` and `android/.../E2e.kt`.

- Each side has a static P-256 key. Public keys are exchanged through the server at pairing time and then pinned
  (trust on first use; a changed key is logged, or refused in *strict* mode).
- Every adb connection does a triple Diffie-Hellman handshake with fresh ephemeral keys (forward secrecy),
  HKDF-SHA256, then AES-256-GCM frames with per-direction counter nonces. Both sides must decrypt a confirmation
  frame before any adb byte flows, so a relay that swaps keys gets nothing.
- The **safety code** is a hash of both static public keys. Comparing it between the app and the PC rules out a
  malicious server at pairing time.
- The app refuses plaintext streams when it is paired with a hosted account, so a relay can't downgrade it.

## Running your own hosted service

`hosted/` is the multi-user service behind bridge.idlesys.xyz: accounts, dashboard, admin page, QR pairing and the
end-to-end encrypted relay, in one Node process (Node 22.13+, SQLite built in).

```bash
cd hosted && npm ci
PUBLIC_URL=https://bridge.example.com node src/admin-cli.js create-owner yourname   # prints a one-time link to set your password
PUBLIC_URL=https://bridge.example.com pm2 start ecosystem.config.js && pm2 save     # listens on 127.0.0.1:8797
```

Point an HTTPS tunnel or reverse proxy at `127.0.0.1:8797` (WebSockets on). Then:

- **Sign-ups**: `approval` (default: you approve each account on the Admin tab), `open` or `closed`.
- **Limits** (Admin → Settings, or per user): phones per user (3), speed per phone (1024 KB/s), data per user per
  day (2048 MB), adb connections per phone (8) and in total (200), max accounts (100).
- **Data**: `hosted/data/hosted.db`, a daily backup in `hosted/data/backups/` (kept 14 days), and an audit log (90 days).
  Passwords are scrypt hashes; device keys and sessions are stored only as SHA-256 hashes.
- **Admin CLI**: `node src/admin-cli.js users | status <user> <active|pending|disabled> | reset-link <user> | signup <mode>`.
- **Tests**: `npm test` runs the server, the real PC client and a simulated phone end to end.
- Users who forget their password get a one-time reset link from you (Admin → Reset link). There is no email.

## Building the APK

Needs JDK 17+ and the Android SDK (`ANDROID_HOME`, or `sdk.dir` in `android/local.properties`).

```bash
./scripts/build-apk.sh        # or .\scripts\build-apk.ps1 on Windows
```

This produces `adb-bridge.apk` (used by `adb-bridge setup`) and `dist/adb-bridge-<version>.apk`. Release
builds are signed with the key given by `ADB_BRIDGE_KEYSTORE`, `ADB_BRIDGE_KEYSTORE_PASSWORD`,
`ADB_BRIDGE_KEY_ALIAS` and `ADB_BRIDGE_KEY_PASSWORD` (env vars or `-P` Gradle properties). Without them
they use your debug key. An APK signed with a different key can't install over an existing one.

## CI and releases

- `.github/workflows/ci.yml` runs on every push and PR. It syntax-checks the Node code, smoke-tests the
  relay's auth, runs the hosted service's end-to-end test and the Kotlin crypto tests (vectors shared with
  the Node implementation), and builds the APK (downloadable as a workflow artifact).
- `.github/workflows/release.yml` runs when you push a tag `v<versionName>` (e.g. `v1.2`). It builds a
  signed APK and publishes a GitHub release with the APK and `SHA256SUMS.txt`. Signing uses the repository
  secrets `ADB_BRIDGE_KEYSTORE_BASE64`, `ADB_BRIDGE_KEYSTORE_PASSWORD`, `ADB_BRIDGE_KEY_ALIAS` (and
  optionally `ADB_BRIDGE_KEY_PASSWORD`). A fork without them gets a debug-signed APK.

To cut a release: bump `versionCode` and `versionName` in `android/app/build.gradle.kts`, commit, then
`git tag v1.3 && git push --tags`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `adb-bridge status`: phone offline | App not running or no internet on the phone; open the app, check its log |
| App says *relay rejected the token (401)* | Token on phone ≠ `relay/token.txt`: re-run `adb-bridge setup` over USB |
| App says *Root denied* | Grant ADB Bridge root in KernelSU / Magisk |
| public URL not reachable | Tunnel / reverse proxy down, or it doesn't pass WebSockets |
| `127.0.0.1:15555 offline` | A stream dropped; the client reconnects within a few seconds |
| `unauthorized` | Accept the *Allow USB debugging?* prompt on the phone |
| LAN path never used | Check firewall on 8789, `lanRelay` IP, and that `setup` ran after creating the cert |

## License

[GPL-3.0](LICENSE)

'use strict';
// SQLite (node:sqlite, built into Node >= 22.13) in WAL mode, with a daily VACUUM INTO backup.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR, DEFAULTS } = require('./config');

fs.mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'hosted.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass TEXT,                               -- scrypt$N$r$p$salt$hash, NULL until set via a setup link
  role TEXT NOT NULL DEFAULT 'user',       -- user | admin | owner
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | active | disabled
  note TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL,
  last_login INTEGER,
  max_devices INTEGER, rate_kbps INTEGER, daily_mb INTEGER,   -- NULL = site default
  bytes_day TEXT, bytes_today INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL, expires INTEGER NOT NULL, ip TEXT, ua TEXT
);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone_key_hash TEXT UNIQUE, pc_key_hash TEXT UNIQUE,
  phone_pub TEXT, pc_pub TEXT,
  created INTEGER NOT NULL, last_seen INTEGER
);
CREATE TABLE IF NOT EXISTS pair_codes (
  code_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                      -- phone | pc
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS links (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,                   -- set-password
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, user_id INTEGER, ip TEXT, action TEXT NOT NULL, detail TEXT
);
CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);
CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
`);

const q = (sql) => db.prepare(sql);
const now = () => Date.now();

function setting(key) {
  const r = q('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? JSON.parse(r.value) : DEFAULTS[key];
}
function setSetting(key, value) {
  q('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
function allSettings() {
  return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, setting(k)]));
}

function audit(userId, ip, action, detail = '') {
  q('INSERT INTO audit(ts, user_id, ip, action, detail) VALUES(?, ?, ?, ?, ?)').run(now(), userId ?? null, ip || null, action, String(detail).slice(0, 500));
}

/** Effective limits for a user row. */
function limitsOf(u) {
  return {
    maxDevices: u.max_devices ?? setting('maxDevices'),
    rateKBps: u.rate_kbps ?? setting('rateKBps'),
    dailyMB: u.daily_mb ?? setting('dailyMB'),
  };
}

function cleanup() {
  const t = now();
  q('DELETE FROM sessions WHERE expires < ?').run(t);
  q('DELETE FROM pair_codes WHERE expires < ?').run(t);
  q('DELETE FROM links WHERE expires < ?').run(t);
  q('DELETE FROM audit WHERE ts < ?').run(t - 90 * 864e5);
}

function backup() {
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(DATA_DIR, 'backups');
  const file = path.join(dir, `hosted-${day}.db`);
  if (!fs.existsSync(file)) {
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const old = fs.readdirSync(dir).filter((f) => /^hosted-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -14);
    for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  }
}

module.exports = { db, q, now, setting, setSetting, allSettings, audit, limitsOf, cleanup, backup };

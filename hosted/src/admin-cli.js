#!/usr/bin/env node
'use strict';
// Operator CLI for the hosted service (works while the server runs; SQLite handles the locking).
//   node src/admin-cli.js create-owner <username>     -> prints a one-time link to set the password
//   node src/admin-cli.js reset-link <username>       -> new one-time set-password link
//   node src/admin-cli.js users
//   node src/admin-cli.js status <username> <active|pending|disabled>
//   node src/admin-cli.js role <username> <user|admin>
//   node src/admin-cli.js signup <closed|approval|open>
//   node src/admin-cli.js settings
// Set DATA_DIR / PUBLIC_URL the same way as for the server.
const cfg = require('./config');
const { q, now, setSetting, allSettings, audit } = require('./db');
const auth = require('./auth');

const [cmd, a, b] = process.argv.slice(2);
const user = (name) => q('SELECT * FROM users WHERE username = ?').get(String(name || '')) || (console.error(`no user ${name}`), process.exit(1));
const link = (u) => `${cfg.PUBLIC_URL}/set-password#${auth.createLink(u.id)}`;

switch (cmd) {
  case 'create-owner': {
    if (!auth.USERNAME_RE.test(String(a || ''))) { console.error('username: 3-32 letters, digits, . _ -'); process.exit(1); }
    if (q('SELECT 1 FROM users WHERE role = \'owner\'').get()) { console.error('an owner already exists (use reset-link)'); process.exit(1); }
    q('INSERT INTO users(username, role, status, created) VALUES(?, \'owner\', \'active\', ?)').run(a, now());
    const u = user(a);
    audit(u.id, 'cli', 'owner.create');
    console.log(`owner ${a} created. Open this link within ${cfg.LINK_HOURS} h to set the password (works once):\n${link(u)}`);
    break;
  }
  case 'reset-link': {
    const u = user(a);
    audit(u.id, 'cli', 'reset-link');
    console.log(`one-time set-password link for ${u.username} (valid ${cfg.LINK_HOURS} h):\n${link(u)}`);
    break;
  }
  case 'users':
    for (const u of q('SELECT u.*, (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) n FROM users u ORDER BY created').all()) {
      console.log(`${u.username.padEnd(20)} ${u.role.padEnd(6)} ${u.status.padEnd(9)} devices ${u.n}  ${new Date(u.created).toISOString().slice(0, 10)}  ${u.note.slice(0, 50)}`);
    }
    break;
  case 'status':
    if (!['active', 'pending', 'disabled'].includes(b)) { console.error('status: active | pending | disabled'); process.exit(1); }
    q('UPDATE users SET status = ? WHERE id = ?').run(b, user(a).id);
    if (b === 'disabled') auth.endAllSessions(user(a).id);
    console.log(`${a} -> ${b} (live connections drop within 30 s)`);
    break;
  case 'role':
    if (!['user', 'admin'].includes(b)) { console.error('role: user | admin'); process.exit(1); }
    q('UPDATE users SET role = ? WHERE id = ? AND role != \'owner\'').run(b, user(a).id);
    console.log(`${a} -> ${b}`);
    break;
  case 'signup':
    if (!['closed', 'approval', 'open'].includes(a)) { console.error('signup: closed | approval | open'); process.exit(1); }
    setSetting('signupMode', a);
    console.log(`sign-up mode: ${a}`);
    break;
  case 'settings':
    console.log(allSettings());
    break;
  default:
    console.log(require('node:fs').readFileSync(__filename, 'utf8').split('\n').slice(2, 11).join('\n'));
}

'use strict';
// Settings come from the environment (pm2 ecosystem / systemd). Runtime-editable settings (signup mode,
// default limits) live in the database and are changed from the admin page.
const path = require('node:path');

const PUBLIC_URL = String(process.env.PUBLIC_URL || 'http://127.0.0.1:8797').replace(/\/+$/, '');

module.exports = {
  PORT: Number(process.env.PORT || 8797),
  HOST: process.env.HOST || '127.0.0.1',
  PUBLIC_URL,
  PUBLIC_WS: PUBLIC_URL.replace(/^http/, 'ws'),
  ORIGIN: new URL(PUBLIC_URL).origin,
  SECURE: PUBLIC_URL.startsWith('https://'),
  DATA_DIR: path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data')),
  // Only trust cf-connecting-ip / x-forwarded-for when the TCP peer is this machine (the tunnel / proxy).
  TRUST_LOCAL_PROXY: process.env.TRUST_LOCAL_PROXY !== '0',
  APP_DOWNLOAD_URL: process.env.APP_DOWNLOAD_URL || 'https://github.com/KeiraOMG0/adb-relay/releases/latest',
  REPO_URL: process.env.REPO_URL || 'https://github.com/KeiraOMG0/adb-relay',
  OPERATOR: process.env.OPERATOR || 'the operator of this site',

  // Defaults; the admin page can change them (stored in the settings table).
  DEFAULTS: {
    signupMode: 'approval',        // closed | approval | open
    maxDevices: 3,                 // per user
    rateKBps: 1024,                // per device, both directions combined
    dailyMB: 2048,                 // per user per UTC day
    maxStreamsPerDevice: 8,
    maxStreamsTotal: 200,
    maxUsers: 100,
  },

  SESSION_DAYS: 30,
  PAIR_CODE_MINUTES: 15,
  LINK_HOURS: 24,
};

// pm2 process definitions: `pm2 start ecosystem.config.js && pm2 save`
// pm2-windows-startup resurrects these at logon.
module.exports = {
  apps: [
    {
      name: 'adb-relay',
      cwd: __dirname + '/relay',
      script: 'server.js',
      env: { HOST: '127.0.0.1', PORT: '8787', LAN_PORT: '8789' }, // token: relay/token.txt; LAN TLS cert: relay/lan-*.pem
      restart_delay: 2000,
      max_memory_restart: '200M',
    },
    {
      name: 'adb-client',
      cwd: __dirname + '/pc-client',
      script: 'adb-bridge.js', // settings from pc-client/config.json
      restart_delay: 2000,
      max_memory_restart: '200M',
    },
  ],
};

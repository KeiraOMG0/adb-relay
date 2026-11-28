// pm2 definition for the hosted service:  pm2 start hosted/ecosystem.config.js && pm2 save
// PUBLIC_URL must be the https:// address your tunnel / reverse proxy serves (it points at PORT).
module.exports = {
  apps: [
    {
      name: 'adb-hosted',
      cwd: __dirname,
      script: 'src/server.js',
      env: {
        PORT: '8797',
        HOST: '127.0.0.1',
        PUBLIC_URL: process.env.PUBLIC_URL || 'https://bridge.idlesys.xyz',
        // DATA_DIR: 'data',           // default: hosted/data
        // OPERATOR: 'your name',
      },
      restart_delay: 2000,
      max_memory_restart: '300M',
    },
  ],
};

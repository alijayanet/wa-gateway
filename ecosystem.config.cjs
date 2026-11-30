module.exports = {
  apps: [
    {
      name: 'wa-gateway',
      script: 'server.js',
      instances: 1, // Wajib 1 instance untuk Baileys & SQLite single-writer
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};

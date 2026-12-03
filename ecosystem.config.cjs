// Linux VPS PM2 process configuration (on Windows local dev, run `node src/main.mjs` directly)
module.exports = {
  apps: [
    {
      name: "hisame-collector",
      script: "./src/main.mjs",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      exp_backoff_restart_delay: 2000,
      max_restarts: 50,
      min_uptime: "10s",
      kill_timeout: 15000,
      listen_timeout: 10000,
      max_memory_restart: "512M",
      merge_logs: true,
      log_date_format: "YYYY-MM-DD HH:mm:ss Z",
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};

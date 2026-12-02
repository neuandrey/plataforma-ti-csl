"use strict";

module.exports = {
  apps: [
    {
      name: "ti-csl",
      script: "./server.js",
      cwd: "/home/csl/plataforma-ti-csl",
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: "300M",
      env: {
        NODE_ENV: "production",
      },
      error_file: "/home/csl/plataforma-ti-csl/logs/err.log",
      out_file: "/home/csl/plataforma-ti-csl/logs/out.log",
      merge_logs: true,
      time: true,
    },
  ],
};

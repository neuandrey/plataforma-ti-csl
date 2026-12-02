"use strict";

const { Pool } = require("pg");
require("dotenv").config({ quiet: true });

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL nao definida no .env");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
  max: 15,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on("error", err => {
  const t = new Date().toLocaleTimeString("pt-BR", { hour12: false });
  console.error(`[${t}] [DB] Erro em cliente ocioso do pool PostgreSQL: ${err.message}`);
});

async function query(text, params = []) {
  return pool.query(text, params);
}

module.exports = { pool, query };

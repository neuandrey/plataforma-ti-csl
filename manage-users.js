#!/usr/bin/env node
"use strict";

/*
 * CLI de gerenciamento de usuarios no PostgreSQL
 * Comandos:
 *   node manage-users.js list
 *   node manage-users.js add <usuario> <senha> [tech|admin]
 *   node manage-users.js passwd <usuario> <nova_senha>
 *   node manage-users.js role <usuario> <tech|admin>
 *   node manage-users.js remove <usuario>
 *   node manage-users.js verify <usuario> <senha>
 */

const crypto = require("crypto");
const { query, pool } = require("./db");

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })
    .toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function normalizeUsername(username) {
  return String(username || "").normalize("NFC").trim();
}

async function findUser(username) {
  const needle = normalizeUsername(username).toLowerCase();
  const { rows } = await query(
    `SELECT id, username, password_hash, role, active
       FROM users
      WHERE lower(username) = $1
      LIMIT 1`,
    [needle]
  );
  return rows[0] || null;
}

async function addUser(username, password, role = "tech") {
  const name = normalizeUsername(username);
  const cleanRole = String(role || "tech").toLowerCase();
  if (!["tech", "admin"].includes(cleanRole)) {
    console.error(`[ERRO] Role invalido ("${role}"). Use 'tech' ou 'admin'.`);
    process.exit(1);
  }
  if (String(password).length < 4) {
    console.error("[ERRO] A senha deve ter ao menos 4 caracteres.");
    process.exit(1);
  }

  const existing = await findUser(name);
  if (existing) {
    console.error(`[ERRO] Usuario "${existing.username}" ja existe. Use 'passwd' para alterar a senha.`);
    process.exit(1);
  }

  const passwordHash = hashPassword(password);
  await query(
    `INSERT INTO users (username, password_hash, role, active)
     VALUES ($1, $2, $3, TRUE)`,
    [name, passwordHash, cleanRole]
  );

  console.log(`[OK] Usuario "${name}" (${cleanRole}) criado.`);
}

async function listUsers() {
  const { rows } = await query(
    `SELECT username, role, active, created_at
       FROM users
      ORDER BY lower(username)`
  );

  if (!rows.length) {
    console.log("Nenhum usuario cadastrado.");
    return;
  }

  console.log(`\nUsuarios cadastrados (${rows.length}):\n`);
  for (const u of rows) {
    const status = u.active ? "ativo" : "inativo";
    console.log(
      `  - ${u.username} (role: ${u.role || "tech"}, ${status}, criado em ${new Date(
        u.created_at
      ).toLocaleString("pt-BR")})`
    );
  }
  console.log();
}

async function changePassword(username, newPassword) {
  if (String(newPassword).length < 4) {
    console.error("[ERRO] A nova senha deve ter ao menos 4 caracteres.");
    process.exit(1);
  }
  const user = await findUser(username);
  if (!user) {
    console.error(`[ERRO] Usuario "${username}" nao encontrado.`);
    process.exit(1);
  }

  const passwordHash = hashPassword(newPassword);
  await query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [
    passwordHash,
    user.id,
  ]);

  console.log(`[OK] Senha do usuario "${user.username}" atualizada.`);
}

async function changeRole(username, newRole) {
  const cleanRole = String(newRole || "").toLowerCase();
  if (!["tech", "admin"].includes(cleanRole)) {
    console.error(`[ERRO] Role invalido ("${newRole}"). Use 'tech' ou 'admin'.`);
    process.exit(1);
  }
  const user = await findUser(username);
  if (!user) {
    console.error(`[ERRO] Usuario "${username}" nao encontrado.`);
    process.exit(1);
  }

  await query(`UPDATE users SET role = $1 WHERE id = $2`, [cleanRole, user.id]);
  console.log(`[OK] Permissao do usuario "${user.username}" alterada para "${cleanRole}".`);
}

async function removeUser(username) {
  const user = await findUser(username);
  if (!user) {
    console.error(`[ERRO] Usuario "${username}" nao encontrado.`);
    process.exit(1);
  }

  await query(`DELETE FROM users WHERE id = $1`, [user.id]);
  console.log(`[OK] Usuario "${user.username}" removido.`);
}

async function verifyPasswordCommand(username, password) {
  const user = await findUser(username);
  if (!user) {
    console.log("[ERRO] Usuario nao existe.");
    process.exit(1);
  }

  const stored = user.password_hash;
  try {
    const [algo, salt, hash] = String(stored).split("$");
    if (algo !== "scrypt" || !salt || !hash) {
      console.log("[ERRO] Formato de hash invalido.");
      process.exit(1);
    }
    const test = crypto
      .scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })
      .toString("hex");
    const a = Buffer.from(hash, "hex");
    const b = Buffer.from(test, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      console.log("[FALHA] Senha incorreta.");
    } else {
      console.log("[OK] Senha valida.");
    }
  } catch (e) {
    console.log("[ERRO] Falha ao verificar senha:", e.message);
    process.exit(1);
  }
}

async function main() {
  const [, , cmd, arg1, arg2, arg3] = process.argv;
  const command = (cmd || "").toLowerCase();

  try {
    switch (command) {
      case "list":
        await listUsers();
        break;
      case "add":
        if (!arg1 || !arg2) {
          console.error("Uso: node manage-users.js add <usuario> <senha> [tech|admin]");
          process.exit(1);
        }
        await addUser(arg1, arg2, arg3 || "tech");
        break;
      case "passwd":
        if (!arg1 || !arg2) {
          console.error("Uso: node manage-users.js passwd <usuario> <nova_senha>");
          process.exit(1);
        }
        await changePassword(arg1, arg2);
        break;
      case "role":
        if (!arg1 || !arg2) {
          console.error("Uso: node manage-users.js role <usuario> <tech|admin>");
          process.exit(1);
        }
        await changeRole(arg1, arg2);
        break;
      case "remove":
      case "rm":
      case "del":
        if (!arg1) {
          console.error("Uso: node manage-users.js remove <usuario>");
          process.exit(1);
        }
        await removeUser(arg1);
        break;
      case "verify":
        if (!arg1 || !arg2) {
          console.error("Uso: node manage-users.js verify <usuario> <senha>");
          process.exit(1);
        }
        await verifyPasswordCommand(arg1, arg2);
        break;
      default:
        console.log(`
Gerenciador de Usuarios - TI.CSL (PostgreSQL)

Comandos disponiveis:
  node manage-users.js list
  node manage-users.js add <usuario> <senha> [tech|admin]
  node manage-users.js passwd <usuario> <nova_senha>
  node manage-users.js role <usuario> <tech|admin>
  node manage-users.js remove <usuario>
  node manage-users.js verify <usuario> <senha>
`);
        break;
    }
  } catch (e) {
    console.error("[ERRO]", e.message);
    process.exit(1);
  } finally {
    await pool.end().catch(() => {});
    process.exit(0);
  }
}

main();

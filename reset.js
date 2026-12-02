"use strict";

require("dotenv").config({ quiet: true });
const { pool } = require("./db");
const fs = require("fs");
const path = require("path");

async function runReset() {
  console.log("\n----------------------------------------------------");
  console.log(" INICIANDO LIMPEZA DE CHAMADOS E ANEXOS DE TESTE");
  console.log("----------------------------------------------------\n");

  let client;
  try {
    client = await pool.connect();
    console.log("[1/2] Conectado ao PostgreSQL.");
    await client.query("BEGIN");

    const countRes = await client.query("SELECT COUNT(*) AS total FROM tasks");
    const totalTasks = countRes.rows[0]?.total || 0;
    console.log(`      Chamados encontrados para remocao: ${totalTasks}`);

    await client.query("TRUNCATE TABLE task_history, tasks, day_closures RESTART IDENTITY CASCADE");
    console.log("      Tabelas tasks, task_history e day_closures truncadas (sequencia reiniciada em #1).");

    await client.query("COMMIT");

    console.log("\n[2/2] Limpando diretorio public/uploads...");
    const uploadsDir = path.join(__dirname, "public", "uploads");
    let deletedFiles = 0;
    if (fs.existsSync(uploadsDir)) {
      const files = fs.readdirSync(uploadsDir);
      for (const file of files) {
        if (file === ".gitkeep") continue;
        const filePath = path.join(uploadsDir, file);
        try {
          if (fs.statSync(filePath).isFile()) {
            fs.unlinkSync(filePath);
            deletedFiles++;
          }
        } catch (e) {
          console.warn(`      [WARN] Falha ao remover ${file}: ${e.message}`);
        }
      }
      console.log(`      Arquivos removidos: ${deletedFiles}`);
    } else {
      fs.mkdirSync(uploadsDir, { recursive: true });
      console.log("      Diretorio public/uploads recriado.");
    }

    console.log("\n[OK] Limpeza concluida. Usuarios e equipamentos preservados.\n");
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch (_) {}
    }
    console.error("[ERROR] Falha durante a limpeza:", err.message);
    process.exit(1);
  } finally {
    if (client) client.release();
    await pool.end();
  }
}

runReset();

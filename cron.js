"use strict";

const cron = require("node-cron");
const { sendWeeklyReport } = require("./mailer");
const { notifySlaBreach } = require("./alerts");

function log(msg) {
  const t = new Date().toLocaleTimeString("pt-BR", {
    hour12: false,
    timeZone: "America/Sao_Paulo",
  });
  console.log(`[${t}] ${msg}`);
}

function parseWeeklyCronExpression(hourMinute) {
  const fallback = "0 19 * * 5";
  if (!hourMinute || !hourMinute.includes(":")) return fallback;
  const [h, m] = hourMinute.split(":").map(Number);
  if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    log(`[WARN] REPORT_HOUR invalido ("${hourMinute}"), usando padrao Sexta 19:00`);
    return fallback;
  }
  return `${m} ${h} * * 5`;
}

function parseDailyCronExpression(hourMinute) {
  const fallback = "0 20 * * *";
  if (!hourMinute || !hourMinute.includes(":")) return fallback;
  const [h, m] = hourMinute.split(":").map(Number);
  if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    log(`[WARN] Horario diario invalido ("${hourMinute}"), usando padrao 20:00`);
    return fallback;
  }
  return `${m} ${h} * * *`;
}

async function checkSlaViolations(queryFn = null) {
  const q = queryFn || require("./db").query;
  try {
    const { rows } = await q(`
      SELECT id, title, priority, requester, sector, requester_phone, created_at
        FROM tasks
       WHERE status = 'open'
         AND (lower(priority) LIKE '%urgente%')
         AND sla_warned_at IS NULL
         AND created_at <= NOW() - INTERVAL '30 minutes'
       ORDER BY created_at ASC
    `);

    if (!rows.length) return { checked: 0, warned: 0 };

    let warnedCount = 0;
    for (const task of rows) {
      const elapsedMin = Math.round((Date.now() - new Date(task.created_at).getTime()) / 60000);
      log(`[SLA] Chamado urgente #${task.id} (${task.title}) pendente ha ${elapsedMin} min`);
      try {
        await notifySlaBreach(task, elapsedMin);
        await q(`UPDATE tasks SET sla_warned_at = NOW() WHERE id = $1`, [task.id]);
        warnedCount++;
      } catch (e) {
        log(`[WARN] Falha ao enviar alerta de SLA para chamado #${task.id}: ${e.message}`);
      }
    }
    return { checked: rows.length, warned: warnedCount };
  } catch (err) {
    log(`[WARN] Erro ao verificar violacoes de SLA: ${err.message}`);
    return { error: err.message };
  }
}

function startCron(options = {}) {
  const { onAutoCloseDay, onDbMaintenance } = options || {};
  const reportHour = process.env.REPORT_HOUR || "19:00";
  const expression = parseWeeklyCronExpression(reportHour);

  const autoCloseHour = process.env.AUTO_CLOSE_DAY_HOUR || "20:00";
  const closeDayExpr = parseDailyCronExpression(autoCloseHour);

  const dbMaintHour = process.env.DB_MAINTENANCE_HOUR || "03:30";
  const dbMaintExpr = parseDailyCronExpression(dbMaintHour);

  log(`[CRON] Relatorio semanal agendado para Sexta-feira as ${reportHour} (${expression})`);
  log(`[CRON] Fechamento diario agendado as ${autoCloseHour} (${closeDayExpr})`);
  log(`[CRON] Manutencao PostgreSQL agendada as ${dbMaintHour} (${dbMaintExpr})`);
  log(`[CRON] Monitor de SLA ativo (ciclo de 5 min para chamados urgentes > 30 min)`);

  cron.schedule(
    dbMaintExpr,
    async () => {
      log(`[CRON] Executando manutencao programada do PostgreSQL (${dbMaintHour})...`);
      try {
        if (typeof onDbMaintenance === "function") {
          await onDbMaintenance();
        }
      } catch (err) {
        log(`[ERROR] Falha na manutencao automatica do banco (${dbMaintHour}): ${err.message}`);
      }
    },
    { timezone: "America/Sao_Paulo" }
  );

  cron.schedule(
    closeDayExpr,
    async () => {
      log(`[CRON] Iniciando fechamento automatico dos chamados concluidos (${autoCloseHour})...`);
      try {
        if (typeof onAutoCloseDay === "function") {
          const res = await onAutoCloseDay();
          if (res && res.closure) {
            log(`[CRON] Lote diario #${res.closure.id} fechado com ${res.taskCount} chamado(s).`);
          } else {
            log(`[CRON] Nenhum chamado concluido pendente para fechamento hoje.`);
          }
        }
      } catch (err) {
        log(`[ERROR] Falha no fechamento automatico (${autoCloseHour}): ${err.message}`);
      }
    },
    { timezone: "America/Sao_Paulo" }
  );

  cron.schedule(
    expression,
    async () => {
      log("[CRON] Enviando relatorio executivo semanal...");
      try {
        await sendWeeklyReport();
      } catch (err) {
        log(`[ERROR] Falha ao enviar relatorio semanal: ${err.message}`);
      }
    },
    { timezone: "America/Sao_Paulo" }
  );

  cron.schedule("*/5 * * * *", async () => {
    try {
      await checkSlaViolations();
    } catch (err) {
      log(`[WARN] Erro na rotina de verificacao de SLA: ${err.message}`);
    }
  });
}

module.exports = { startCron, checkSlaViolations, parseDailyCronExpression };

"use strict";

// mailer.js - Módulo de Relatório Diário (opcional/manual) e Semanal com Dashboard (automático sexta 19h) - TI.CSL
const nodemailer = require("nodemailer");
const { query } = require("./db");

require("dotenv").config({ quiet: true });

const EMAIL_HOST = process.env.EMAIL_HOST || "smtp.gmail.com";
const EMAIL_PORT = parseInt(process.env.EMAIL_PORT || "587", 10);
const EMAIL_SECURE = process.env.EMAIL_SECURE === "true"; // false = STARTTLS
const EMAIL_USER = (process.env.EMAIL_USER || "").trim();
const EMAIL_PASS = (process.env.EMAIL_PASS || "").replace(/\s+/g, "");
const BOSS_EMAIL = (process.env.BOSS_EMAIL || "").trim();

function log(msg) {
  const t = new Date().toLocaleTimeString("pt-BR", {
    hour12: false,
    timeZone: "America/Sao_Paulo",
  });
  console.log(`[${t}] ${msg}`);
}

function createTransporter() {
  if (!EMAIL_USER || !EMAIL_PASS) {
    throw new Error("EMAIL_USER ou EMAIL_PASS não configurados no .env");
  }
  return nodemailer.createTransport({
    host: EMAIL_HOST,
    port: EMAIL_PORT,
    secure: EMAIL_SECURE,
    auth: {
      user: EMAIL_USER,
      pass: EMAIL_PASS,
    },
    tls: {
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
    },
  });
}

/**
 * Busca os dados do relatório para o modo 'daily' (hoje) ou 'weekly' (últimos 7 dias)
 */
async function fetchReportData(mode = "weekly") {
  const isWeekly = mode === "weekly";

  const sqlCreatedFilter = isWeekly
    ? `(created_at AT TIME ZONE 'America/Sao_Paulo')::date >= ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date - INTERVAL '6 days')`
    : `(created_at AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;

  const sqlCompletedFilter = isWeekly
    ? `(completed_at AT TIME ZONE 'America/Sao_Paulo')::date >= ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date - INTERVAL '6 days')`
    : `(completed_at AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;

  const [
    { rows: abertosPeriodo },
    { rows: concluidosPeriodo },
    { rows: pendentes },
    { rows: urgentes },
    { rows: topCategorias },
    { rows: topSetores },
    { rows: porTecnico },
    { rows: porPrioridade },
    { rows: evolucaoDiaria },
    { rows: detalheConcluidos },
    { rows: detalhePendentes },
  ] = await Promise.all([
    query(
      `SELECT COUNT(*) AS total
         FROM tasks
        WHERE ${sqlCreatedFilter}
          AND status != 'deleted'`
    ),
    query(
      `SELECT COUNT(*) AS total
         FROM tasks
        WHERE ${sqlCompletedFilter}
          AND status = 'done'`
    ),
    query(
      `SELECT COUNT(*) AS total
         FROM tasks
        WHERE status = 'open'`
    ),
    query(
      `SELECT COUNT(*) AS total
         FROM tasks
        WHERE status = 'open'
          AND priority = 'Urgente'`
    ),
    query(
      `SELECT COALESCE(NULLIF(TRIM(category), ''), 'Outros') AS nome, COUNT(*)::int AS total
         FROM tasks
        WHERE (${sqlCreatedFilter} OR ${sqlCompletedFilter})
          AND status != 'deleted'
        GROUP BY 1
        ORDER BY total DESC
        LIMIT 8`
    ),
    query(
      `SELECT COALESCE(NULLIF(TRIM(sector), ''), 'Geral / Não informado') AS nome, COUNT(*)::int AS total
         FROM tasks
        WHERE (${sqlCreatedFilter} OR ${sqlCompletedFilter})
          AND status != 'deleted'
        GROUP BY 1
        ORDER BY total DESC
        LIMIT 8`
    ),
    query(
      `SELECT COALESCE(NULLIF(TRIM(completed_by), ''), 'Equipe TI') AS tecnico, COUNT(*)::int AS total
         FROM tasks
        WHERE ${sqlCompletedFilter}
          AND status = 'done'
        GROUP BY 1
        ORDER BY total DESC`
    ),
    query(
      `SELECT
         CASE
           WHEN priority = 'Urgente' THEN 'Urgente'
           WHEN priority = 'Alta' THEN 'Alta'
           WHEN priority IN ('Média', 'Media') THEN 'Média'
           ELSE 'Baixa'
         END AS prio,
         COUNT(*)::int AS total
       FROM tasks
       WHERE (${sqlCreatedFilter} OR ${sqlCompletedFilter})
         AND status != 'deleted'
       GROUP BY 1`
    ),
    query(
      `SELECT
         TO_CHAR(d::date, 'DD/MM') AS data_curta,
         EXTRACT(DOW FROM d::date)::int AS dow,
         (SELECT COUNT(*)::int FROM tasks WHERE (created_at AT TIME ZONE 'America/Sao_Paulo')::date = d::date AND status != 'deleted') AS abertos,
         (SELECT COUNT(*)::int FROM tasks WHERE (completed_at AT TIME ZONE 'America/Sao_Paulo')::date = d::date AND status = 'done') AS concluidos
       FROM generate_series(
         (NOW() AT TIME ZONE 'America/Sao_Paulo')::date - INTERVAL '6 days',
         (NOW() AT TIME ZONE 'America/Sao_Paulo')::date,
         INTERVAL '1 day'
       ) AS d
       ORDER BY d::date ASC`
    ),
    query(
      `SELECT
         t.id,
         t.title,
         t.description,
         t.category,
         t.priority,
         t.requester,
         t.sector,
         t.completed_by,
         t.completed_at,
         t.resolution_text
       FROM tasks t
       WHERE ${sqlCompletedFilter.replace(/completed_at/g, "t.completed_at")}
         AND t.status = 'done'
       ORDER BY t.completed_at DESC`
    ),
    query(
      `SELECT
         t.id,
         t.title,
         t.description,
         t.category,
         t.priority,
         t.requester,
         t.sector,
         t.created_at,
         t.status_note
       FROM tasks t
       WHERE t.status = 'open'
       ORDER BY
         CASE t.priority
           WHEN 'Urgente' THEN 0
           WHEN 'Alta'    THEN 1
           WHEN 'Média'   THEN 2
           WHEN 'Media'   THEN 2
           ELSE 3
         END,
         t.id ASC`
    ),
  ]);

  return {
    mode,
    abertosPeriodo: parseInt(abertosPeriodo[0]?.total || 0, 10),
    concluidosPeriodo: parseInt(concluidosPeriodo[0]?.total || 0, 10),
    pendentes: parseInt(pendentes[0]?.total || 0, 10),
    urgentes: parseInt(urgentes[0]?.total || 0, 10),
    topCategorias,
    topSetores,
    porTecnico,
    porPrioridade,
    evolucaoDiaria,
    detalheConcluidos,
    detalhePendentes,
  };
}

function formatHora(iso, includeDate = false) {
  if (!iso) return "—";
  if (includeDate) {
    return new Date(iso).toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "America/Sao_Paulo",
    });
  }
  return new Date(iso).toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  });
}

function formatDataHoraCurta(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  });
}

function labelPeriodo(isWeekly) {
  const now = new Date();
  if (!isWeekly) {
    return now.toLocaleDateString("pt-BR", {
      weekday: "long",
      day: "2-digit",
      month: "long",
      year: "numeric",
      timeZone: "America/Sao_Paulo",
    });
  }
  const start = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const fmt = d =>
    d.toLocaleDateString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      timeZone: "America/Sao_Paulo",
    });
  return `${fmt(start)} a ${fmt(now)}`;
}

function prioColor(p) {
  const map = {
    Urgente: { bg: "#FEE2E2", text: "#991B1B", border: "#FCA5A5" },
    Alta: { bg: "#FEF3C7", text: "#92400E", border: "#FCD34D" },
    Média: { bg: "#E0F2FE", text: "#075985", border: "#BAE6FD" },
    Media: { bg: "#E0F2FE", text: "#075985", border: "#BAE6FD" },
    Baixa: { bg: "#F1F5F9", text: "#475569", border: "#CBD5E1" },
  };
  return map[p] || { bg: "#F1F5F9", text: "#475569", border: "#CBD5E1" };
}

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderBarTableRows(items, barColor, emptyMsg) {
  if (!Array.isArray(items) || !items.length) {
    return `<tr><td colspan="2" style="padding:16px;text-align:center;color:#94A3B8;font-size:12px;">${escHtml(emptyMsg)}</td></tr>`;
  }
  const sumAll = Math.max(items.reduce((acc, i) => acc + (parseInt(i.total, 10) || 0), 0), 1);
  const max = Math.max(...items.map(i => parseInt(i.total, 10) || 0), 1);
  return items
    .map((item, idx) => {
      const total = parseInt(item.total, 10) || 0;
      const pctBar = Math.max(Math.round((total / max) * 100), 6);
      const pctShare = Math.round((total / sumAll) * 100);
      const isLast = idx === items.length - 1;
      return `
        <tr>
          <td style="padding:10px 14px;font-size:12px;color:#1E293B;font-weight:600;${isLast ? "" : "border-bottom:1px solid #F1F5F9;"}">${escHtml(item.nome)}</td>
          <td style="padding:10px 14px;width:52%;${isLast ? "" : "border-bottom:1px solid #F1F5F9;"}">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td width="100%" style="padding-right:10px;">
                  <div style="background:#E2E8F0;border-radius:999px;height:8px;width:100%;overflow:hidden;">
                    <div style="width:${pctBar}%;background:${barColor};border-radius:999px;height:8px;"></div>
                  </div>
                </td>
                <td style="font-size:12px;font-weight:700;color:#0F2742;white-space:nowrap;">${total} <span style="font-size:10px;font-weight:500;color:#64748B;">(${pctShare}%)</span></td>
              </tr>
            </table>
          </td>
        </tr>`;
    })
    .join("");
}

const DIAS_SEMANA_CURTO = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

function renderWeeklyDashboardHtml(data) {
  const {
    abertosPeriodo,
    concluidosPeriodo,
    pendentes,
    topCategorias,
    topSetores,
    porPrioridade,
    evolucaoDiaria,
  } = data;

  // 1. Destaques Executivos (Insights da Semana)
  const topSetor = topSetores && topSetores.length ? topSetores[0] : null;
  const topCat = topCategorias && topCategorias.length ? topCategorias[0] : null;

  let diaPico = null;
  if (Array.isArray(evolucaoDiaria) && evolucaoDiaria.length) {
    for (const d of evolucaoDiaria) {
      const mov = (parseInt(d.abertos, 10) || 0) + (parseInt(d.concluidos, 10) || 0);
      if (!diaPico || mov > diaPico.mov) {
        diaPico = {
          label: `${DIAS_SEMANA_CURTO[d.dow] || ""} (${d.data_curta})`,
          abertos: parseInt(d.abertos, 10) || 0,
          concluidos: parseInt(d.concluidos, 10) || 0,
          mov,
        };
      }
    }
  }

  // 2. Gráfico Dia a Dia da Semana (Barras Horizontais Duplas: Abertos vs Resolvidos)
  const maxDiaVal = Math.max(
    ...(evolucaoDiaria || []).map(d => Math.max(parseInt(d.abertos, 10) || 0, parseInt(d.concluidos, 10) || 0)),
    1
  );

  const dailyChartRows = (evolucaoDiaria || [])
    .map((d, idx) => {
      const ab = parseInt(d.abertos, 10) || 0;
      const co = parseInt(d.concluidos, 10) || 0;
      const abPct = ab > 0 ? Math.max(Math.round((ab / maxDiaVal) * 100), 6) : 0;
      const coPct = co > 0 ? Math.max(Math.round((co / maxDiaVal) * 100), 6) : 0;
      const diaNome = DIAS_SEMANA_CURTO[d.dow] || "";
      const isLast = idx === evolucaoDiaria.length - 1;

      return `
        <tr>
          <td width="88" style="padding:8px 10px;font-size:11px;font-weight:700;color:#1E293B;white-space:nowrap;${isLast ? "" : "border-bottom:1px solid #F1F5F9;"}">
            ${diaNome} <span style="color:#64748B;font-weight:500;">${escHtml(d.data_curta)}</span>
          </td>
          <td style="padding:8px 12px;${isLast ? "" : "border-bottom:1px solid #F1F5F9;"}">
            <!-- Barra Abertos -->
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:4px;">
              <tr>
                <td width="100%" style="padding-right:8px;">
                  <div style="background:#F1F5F9;border-radius:999px;height:7px;width:100%;overflow:hidden;">
                    <div style="width:${abPct}%;background:#3B82F6;border-radius:999px;height:7px;"></div>
                  </div>
                </td>
                <td width="65" style="font-size:10px;color:#1D4ED8;font-weight:700;white-space:nowrap;text-align:right;">
                  ${ab} aberto(s)
                </td>
              </tr>
            </table>
            <!-- Barra Concluídos -->
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td width="100%" style="padding-right:8px;">
                  <div style="background:#F1F5F9;border-radius:999px;height:7px;width:100%;overflow:hidden;">
                    <div style="width:${coPct}%;background:#10B981;border-radius:999px;height:7px;"></div>
                  </div>
                </td>
                <td width="65" style="font-size:10px;color:#047857;font-weight:700;white-space:nowrap;text-align:right;">
                  ${co} resolv.
                </td>
              </tr>
            </table>
          </td>
        </tr>`;
    })
    .join("");

  // 3. Distribuição por Prioridade
  const prioMap = { Urgente: 0, Alta: 0, Média: 0, Baixa: 0 };
  for (const row of porPrioridade || []) {
    if (prioMap[row.prio] !== undefined) {
      prioMap[row.prio] += parseInt(row.total, 10) || 0;
    }
  }
  const totalPrio = Math.max(
    prioMap.Urgente + prioMap.Alta + prioMap.Média + prioMap.Baixa,
    1
  );

  const prioConfigs = [
    { key: "Urgente", label: "🚨 Urgente", color: "#EF4444", bg: "#FEF2F2", text: "#991B1B" },
    { key: "Alta",    label: "⚡ Alta",    color: "#F59E0B", bg: "#FFFBEB", text: "#92400E" },
    { key: "Média",   label: "🔵 Média",   color: "#3B82F6", bg: "#EFF6FF", text: "#1E40AF" },
    { key: "Baixa",   label: "⚪ Baixa",   color: "#64748B", bg: "#F8FAFC", text: "#334155" },
  ];

  const prioCardsHtml = prioConfigs
    .map(cfg => {
      const count = prioMap[cfg.key] || 0;
      const pct = Math.round((count / totalPrio) * 100);
      return `
        <td width="25%" style="padding:4px;">
          <div style="background:${cfg.bg};border:1px solid #E2E8F0;border-radius:10px;padding:10px 8px;text-align:center;">
            <div style="font-size:10px;font-weight:700;color:${cfg.text};">${cfg.label}</div>
            <div style="font-size:20px;font-weight:800;color:${cfg.text};margin:3px 0;">${count}</div>
            <div style="background:rgba(0,0,0,0.08);border-radius:999px;height:5px;width:100%;overflow:hidden;margin-top:4px;">
              <div style="width:${pct}%;background:${cfg.color};height:5px;border-radius:999px;"></div>
            </div>
            <div style="font-size:9px;color:#64748B;margin-top:3px;font-weight:600;">${pct}% do volume</div>
          </div>
        </td>`;
    })
    .join("");

  // 4. Barra Empilhada de Balanço da Semana (Concluídos vs Em Aberto)
  const totalBalanco = Math.max(concluidosPeriodo + pendentes, 1);
  const pctConcluidos = Math.round((concluidosPeriodo / totalBalanco) * 100);
  const pctPendentes = 100 - pctConcluidos;

  return `
  <!-- Resumo semanal -->
  <tr>
    <td style="padding:6px 34px 16px;">
      <div style="background:linear-gradient(180deg,#0F2742 0%,#163558 100%);border:1px solid #24456A;border-radius:14px;padding:20px 22px;color:#FFFFFF;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:14px;">
          <tr>
            <td>
              <div style="font-size:10px;font-weight:700;color:#E8C56E;text-transform:uppercase;letter-spacing:1.5px;">📈 PAINEL VISUAL DA SEMANA</div>
              <div style="font-size:17px;font-weight:800;color:#FFFFFF;margin-top:2px;">Dashboard de Performance &amp; Demanda TI</div>
            </td>
            <td align="right">
              <span style="font-size:11px;color:#B8CDE0;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.15);padding:4px 10px;border-radius:999px;">
                Últimos 7 dias
              </span>
            </td>
          </tr>
        </table>

        <!-- 3 CARDS DE INSIGHTS RÁPIDOS DA SEMANA -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:14px;">
          <tr>
            <td width="33.3%" style="padding-right:6px;">
              <div style="background:rgba(255,255,255,0.07);border:1px solid rgba(212,168,75,0.35);border-radius:10px;padding:10px 12px;">
                <div style="font-size:10px;color:#E8C56E;text-transform:uppercase;font-weight:700;">🏢 Setor nº 1 da Semana</div>
                <div style="font-size:14px;font-weight:800;color:#FFFFFF;margin-top:3px;">${topSetor ? escHtml(topSetor.nome) : "—"}</div>
                <div style="font-size:11px;color:#B8CDE0;margin-top:1px;">${topSetor ? `${topSetor.total} chamado(s)` : "Sem chamados"}</div>
              </div>
            </td>
            <td width="33.3%" style="padding:0 3px;">
              <div style="background:rgba(255,255,255,0.07);border:1px solid rgba(123,163,201,0.35);border-radius:10px;padding:10px 12px;">
                <div style="font-size:10px;color:#7BA3C9;text-transform:uppercase;font-weight:700;">📂 Maior Demanda</div>
                <div style="font-size:14px;font-weight:800;color:#FFFFFF;margin-top:3px;">${topCat ? escHtml(topCat.nome) : "—"}</div>
                <div style="font-size:11px;color:#B8CDE0;margin-top:1px;">${topCat ? `${topCat.total} ocorrência(s)` : "Sem registros"}</div>
              </div>
            </td>
            <td width="33.3%" style="padding-left:6px;">
              <div style="background:rgba(255,255,255,0.07);border:1px solid rgba(74,222,128,0.35);border-radius:10px;padding:10px 12px;">
                <div style="font-size:10px;color:#4ADE80;text-transform:uppercase;font-weight:700;">🔥 Dia de Maior Pico</div>
                <div style="font-size:14px;font-weight:800;color:#FFFFFF;margin-top:3px;">${diaPico && diaPico.mov > 0 ? escHtml(diaPico.label) : "—"}</div>
                <div style="font-size:11px;color:#B8CDE0;margin-top:1px;">${diaPico && diaPico.mov > 0 ? `${diaPico.abertos} abertos / ${diaPico.concluidos} resolv.` : "Movimento estável"}</div>
              </div>
            </td>
          </tr>
        </table>

        <!-- BARRA EMPILHADA DE BALANÇO DE RESOLUÇÃO -->
        <div style="background:rgba(0,0,0,0.25);border-radius:10px;padding:10px 14px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:6px;">
            <tr>
              <td style="font-size:11px;color:#EAF1FA;font-weight:700;">⚖️ Balanço de Atendimento Semanal</td>
              <td align="right" style="font-size:11px;color:#B8CDE0;">
                <span style="color:#4ADE80;font-weight:700;">● ${concluidosPeriodo} Resolvidos (${pctConcluidos}%)</span>
                &nbsp;&nbsp;
                <span style="color:#FBBF24;font-weight:700;">● ${pendentes} Pendentes (${pctPendentes}%)</span>
              </td>
            </tr>
          </table>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-radius:999px;overflow:hidden;height:10px;background:#334155;">
            <tr>
              ${pctConcluidos > 0 ? `<td width="${pctConcluidos}%" style="background:#22C55E;height:10px;"></td>` : ""}
              ${pctPendentes > 0 ? `<td width="${pctPendentes}%" style="background:#F59E0B;height:10px;"></td>` : ""}
            </tr>
          </table>
        </div>
      </div>
    </td>
  </tr>

  <!-- GRÁFICO DIA A DIA (ÚLTIMOS 7 DIAS) -->
  <tr>
    <td style="padding:0 34px 16px;">
      <div style="background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
        <div style="background:#F8FAFC;padding:11px 16px;border-bottom:1px solid #E2E8F0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="font-size:13px;font-weight:800;color:#0F2742;">📅 Movimento Diário na Semana (Dia a Dia)</td>
              <td align="right" style="font-size:11px;color:#64748B;">
                <span style="color:#2563EB;font-weight:700;">■ Abertos</span> &nbsp;
                <span style="color:#10B981;font-weight:700;">■ Resolvidos</span>
              </td>
            </tr>
          </table>
        </div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tbody>${dailyChartRows}</tbody>
        </table>
      </div>
    </td>
  </tr>

  <!-- DISTRIBUIÇÃO POR PRIORIDADE -->
  <tr>
    <td style="padding:0 30px 16px;">
      <div style="font-size:13px;font-weight:800;color:#0F2742;margin:0 4px 8px;">⚡ Volume da Semana por Nível de Prioridade</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>${prioCardsHtml}</tr>
      </table>
    </td>
  </tr>`;
}

function buildEmailHtml(data) {
  const {
    mode,
    abertosPeriodo,
    concluidosPeriodo,
    pendentes,
    urgentes,
    topCategorias,
    topSetores,
    porTecnico,
    detalheConcluidos,
    detalhePendentes,
  } = data;

  const isWeekly = mode === "weekly";
  const tituloRelatorio = isWeekly ? "Relatório Semanal" : "Relatório Diário";
  const palavraPeriodo = isWeekly ? "Nesta semana" : "Hoje";
  const labelAbertos = isWeekly ? "Novos na Semana" : "Abertos Hoje";
  const labelConcluidos = isWeekly ? "Resolvidos na Semana" : "Resolvidos Hoje";
  const periodoStr = labelPeriodo(isWeekly);

  const demandaTotal = concluidosPeriodo + pendentes;
  const taxaResolucao =
    demandaTotal > 0 ? Math.round((concluidosPeriodo / demandaTotal) * 100) : 100;

  let resumoExecutivo = `${palavraPeriodo} foram registrados <strong style="color:#0F2742;">${abertosPeriodo} chamado(s)</strong> e a equipe de TI solucionou <strong style="color:#15803D;">${concluidosPeriodo} atendimento(s)</strong>`;
  if (pendentes === 0) {
    resumoExecutivo += `. <strong style="color:#15803D;">100% da fila foi concluída</strong>, sem nenhuma pendência em aberto.`;
  } else {
    resumoExecutivo += `, restando <strong style="color:#B45309;">${pendentes} chamado(s)</strong> em acompanhamento técnico.`;
  }

  const setoresRows = renderBarTableRows(topSetores, "#D4A84B", "Sem registros por setor no período");
  const categoriasRows = renderBarTableRows(topCategorias, "#2563EB", "Sem categorias registradas no período");

  const tecnicosHtml = porTecnico.length
    ? porTecnico
        .map(
          t => `
          <span style="display:inline-block;margin:4px 8px 4px 0;padding:7px 14px;background:#F0F9FF;border:1px solid #BAE6FD;border-radius:999px;font-size:12px;color:#0369A1;">
            👨‍💻 <strong>${escHtml(t.tecnico)}</strong> &nbsp;·&nbsp; <strong style="color:#0F2742;">${t.total}</strong> resolvido(s)
          </span>`
        )
        .join("")
    : `<span style="font-size:12px;color:#94A3B8;">Nenhum chamado concluído no período.</span>`;

  // Dashboard visual exclusivo para o Relatório Semanal
  const weeklyDashboardSection = isWeekly ? renderWeeklyDashboardHtml(data) : "";

  // Cards de Chamados Concluídos
  const concluidosCardsHtml = detalheConcluidos.length
    ? detalheConcluidos
        .map(t => {
          const p = prioColor(t.priority);
          const prioLabel = t.priority === "Media" ? "Média" : t.priority || "Média";
          return `
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
            style="background:#FFFFFF;border:1px solid #E2E8F0;border-left:4px solid #16A34A;border-radius:10px;margin-bottom:10px;overflow:hidden;">
            <tr>
              <td style="padding:14px 16px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td style="vertical-align:top;">
                      <span style="display:inline-block;font-family:Consolas,monospace;font-size:11px;font-weight:700;color:#15803D;background:#DCFCE7;border:1px solid #BBF7D0;border-radius:5px;padding:2px 7px;margin-right:6px;">#${t.id}</span>
                      <span style="font-size:14px;font-weight:700;color:#0F172A;">${escHtml(t.title)}</span>
                    </td>
                    <td align="right" style="vertical-align:top;white-space:nowrap;padding-left:8px;">
                      <span style="display:inline-block;padding:3px 9px;border-radius:999px;font-size:10px;font-weight:700;background:${p.bg};color:${p.text};border:1px solid ${p.border};text-transform:uppercase;">
                        ${escHtml(prioLabel)}
                      </span>
                    </td>
                  </tr>
                </table>

                <div style="font-size:12px;color:#475569;margin-top:7px;line-height:1.5;">
                  🏢 <strong>Setor:</strong> ${escHtml(t.sector || "Geral")}
                  ${t.requester ? ` &nbsp;·&nbsp; 👤 <strong>Solicitante:</strong> ${escHtml(t.requester)}` : ""}
                  &nbsp;·&nbsp; 📂 <strong>Categoria:</strong> ${escHtml(t.category || "Outros")}
                </div>

                ${
                  t.resolution_text
                    ? `<div style="margin-top:9px;padding:9px 12px;background:#F0FDF4;border:1px solid #BBF7D0;border-radius:7px;font-size:12px;color:#14532D;line-height:1.5;">
                        <strong style="color:#15803D;">✔ Solução aplicada:</strong> ${escHtml(t.resolution_text)}
                      </div>`
                    : ""
                }

                <div style="font-size:11px;color:#64748B;margin-top:8px;">
                  👨‍💻 Concluído por <strong style="color:#1E293B;">${escHtml(t.completed_by || "Equipe TI")}</strong> às <strong>${formatHora(t.completed_at, isWeekly)}</strong>
                </div>
              </td>
            </tr>
          </table>`;
        })
        .join("")
    : `<div style="background:#F8FAFC;border:1px dashed #CBD5E1;border-radius:10px;padding:22px;text-align:center;color:#64748B;font-size:13px;">
         Nenhum chamado concluído neste período.
       </div>`;

  // Cards de Chamados Pendentes / Em Andamento
  const pendentesCardsHtml =
    detalhePendentes.length > 0
      ? detalhePendentes
          .map(t => {
            const p = prioColor(t.priority);
            const prioLabel = t.priority === "Media" ? "Média" : t.priority || "Média";
            const noteHtml = t.status_note
              ? `<div style="margin-top:9px;padding:9px 12px;background:#FFFBEB;border:1px solid #FDE68A;border-radius:7px;font-size:12px;color:#78350F;line-height:1.5;">
                   <strong style="color:#B45309;">📌 Andamento / Posição da TI:</strong> ${escHtml(t.status_note)}
                 </div>`
              : `<div style="margin-top:8px;font-size:11px;color:#64748B;">⏳ Aguardando atendimento na fila técnica</div>`;

            return `
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
              style="background:#FFFFFF;border:1px solid #FDE68A;border-left:4px solid #F59E0B;border-radius:10px;margin-bottom:10px;overflow:hidden;">
              <tr>
                <td style="padding:14px 16px;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                    <tr>
                      <td style="vertical-align:top;">
                        <span style="display:inline-block;font-family:Consolas,monospace;font-size:11px;font-weight:700;color:#B45309;background:#FEF3C7;border:1px solid #FDE68A;border-radius:5px;padding:2px 7px;margin-right:6px;">#${t.id}</span>
                        <span style="font-size:14px;font-weight:700;color:#0F172A;">${escHtml(t.title)}</span>
                      </td>
                      <td align="right" style="vertical-align:top;white-space:nowrap;padding-left:8px;">
                        <span style="display:inline-block;padding:3px 9px;border-radius:999px;font-size:10px;font-weight:700;background:${p.bg};color:${p.text};border:1px solid ${p.border};text-transform:uppercase;">
                          ${escHtml(prioLabel)}
                        </span>
                      </td>
                    </tr>
                  </table>

                  <div style="font-size:12px;color:#475569;margin-top:7px;line-height:1.5;">
                    🏢 <strong>Setor:</strong> ${escHtml(t.sector || "Geral")}
                    ${t.requester ? ` &nbsp;·&nbsp; 👤 <strong>Solicitante:</strong> ${escHtml(t.requester)}` : ""}
                    &nbsp;·&nbsp; 📂 <strong>Categoria:</strong> ${escHtml(t.category || "Outros")}
                    &nbsp;·&nbsp; 🕒 <strong>Aberto em:</strong> ${formatDataHoraCurta(t.created_at)}
                  </div>

                  ${noteHtml}
                </td>
              </tr>
            </table>`;
          })
          .join("")
      : `
      <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:10px;padding:16px 20px;text-align:center;color:#15803D;font-size:13px;font-weight:600;">
        🎉 Fila 100% em dia! Não há nenhum chamado pendente no momento.
      </div>`;

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${tituloRelatorio} TI — ${periodoStr}</title>
</head>
<body style="margin:0;padding:0;background:#E2E8F0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E2E8F0;padding:28px 12px;">
<tr><td align="center">
<table role="presentation" width="680" cellpadding="0" cellspacing="0"
  style="max-width:680px;width:100%;background:#FFFFFF;border-radius:16px;
         overflow:hidden;box-shadow:0 10px 30px rgba(15,39,66,0.12);">

  <!-- CABEÇALHO EXECUTIVO -->
  <tr>
    <td style="background:linear-gradient(135deg,#0D1F33 0%,#1E4A7A 100%);padding:30px 36px;border-bottom:4px solid #D4A84B;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td style="vertical-align:middle;">
            <div style="display:inline-block;background:rgba(212,168,75,0.18);border:1px solid rgba(212,168,75,0.45);border-radius:999px;padding:3px 10px;font-size:10px;font-weight:700;color:#E8C56E;letter-spacing:1.5px;text-transform:uppercase;margin-bottom:8px;">
              CASA SÃO LUIZ · TECNOLOGIA DA INFORMAÇÃO
            </div>
            <div style="font-size:24px;font-weight:800;color:#FFFFFF;letter-spacing:-0.3px;">${tituloRelatorio} de Atendimentos</div>
            <div style="font-size:13px;color:#B8CDE0;margin-top:4px;">
              Período de referência: <strong style="color:#FFFFFF;">${periodoStr}</strong>
            </div>
          </td>
          <td align="right" style="vertical-align:middle;">
            <div style="background:rgba(13,31,51,0.65);border:1px solid rgba(255,255,255,0.18);border-radius:12px;padding:10px 16px;display:inline-block;text-align:center;">
              <div style="font-size:10px;color:#8BA7C4;text-transform:uppercase;font-weight:700;letter-spacing:1px;">Taxa de Solução</div>
              <div style="font-size:24px;color:#4ADE80;font-weight:800;margin-top:2px;">${taxaResolucao}%</div>
            </div>
          </td>
        </tr>
      </table>
    </td>
  </tr>

  <!-- RESUMO EXECUTIVO + BARRA DE PROGRESSO -->
  <tr>
    <td style="padding:24px 34px 10px;">
      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-left:4px solid #1E4A7A;padding:14px 18px;border-radius:10px;">
        <div style="font-size:13px;color:#334155;line-height:1.6;">
          ${resumoExecutivo}
        </div>
        <div style="margin-top:10px;background:#E2E8F0;border-radius:999px;height:8px;width:100%;overflow:hidden;">
          <div style="width:${taxaResolucao}%;background:linear-gradient(90deg,#16A34A,#4ADE80);height:8px;border-radius:999px;"></div>
        </div>
      </div>
    </td>
  </tr>

  <!-- 4 CARTÕES DE INDICADORES (KPIs) -->
  <tr>
    <td style="padding:10px 28px 8px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td width="25%" style="padding:6px;">
            <div style="background:#F0F9FF;border:1px solid #BAE6FD;border-radius:12px;padding:14px 10px;text-align:center;">
              <div style="font-size:28px;font-weight:800;color:#0369A1;">${abertosPeriodo}</div>
              <div style="font-size:10px;color:#0284C7;margin-top:4px;text-transform:uppercase;font-weight:700;letter-spacing:0.5px;">${labelAbertos}</div>
            </div>
          </td>
          <td width="25%" style="padding:6px;">
            <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:12px;padding:14px 10px;text-align:center;">
              <div style="font-size:28px;font-weight:800;color:#15803D;">${concluidosPeriodo}</div>
              <div style="font-size:10px;color:#16A34A;margin-top:4px;text-transform:uppercase;font-weight:700;letter-spacing:0.5px;">${labelConcluidos}</div>
            </div>
          </td>
          <td width="25%" style="padding:6px;">
            <div style="background:${pendentes > 0 ? "#FFFBEB" : "#F8FAFC"};border:1px solid ${pendentes > 0 ? "#FDE68A" : "#E2E8F0"};border-radius:12px;padding:14px 10px;text-align:center;">
              <div style="font-size:28px;font-weight:800;color:${pendentes > 0 ? "#B45309" : "#64748B"};">${pendentes}</div>
              <div style="font-size:10px;color:${pendentes > 0 ? "#D97706" : "#64748B"};margin-top:4px;text-transform:uppercase;font-weight:700;letter-spacing:0.5px;">Em Aberto</div>
            </div>
          </td>
          <td width="25%" style="padding:6px;">
            <div style="background:${urgentes > 0 ? "#FEF2F2" : "#F8FAFC"};border:1px solid ${urgentes > 0 ? "#FECACA" : "#E2E8F0"};border-radius:12px;padding:14px 10px;text-align:center;">
              <div style="font-size:28px;font-weight:800;color:${urgentes > 0 ? "#DC2626" : "#64748B"};">${urgentes}</div>
              <div style="font-size:10px;color:${urgentes > 0 ? "#DC2626" : "#64748B"};margin-top:4px;text-transform:uppercase;font-weight:700;letter-spacing:0.5px;">Urgentes</div>
            </div>
          </td>
        </tr>
      </table>
    </td>
  </tr>

  ${weeklyDashboardSection}

  <!-- PRODUTIVIDADE DA EQUIPE TÉCNICA -->
  <tr>
    <td style="padding:4px 34px 16px;">
      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:12px 16px;">
        <div style="font-size:11px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:6px;">
          👨‍💻 Atendimentos Solucionados por Técnico
        </div>
        <div>${tecnicosHtml}</div>
      </div>
    </td>
  </tr>

  <!-- RANKINGS LADO A LADO: SETORES & CATEGORIAS -->
  <tr>
    <td style="padding:4px 28px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td width="50%" valign="top" style="padding:6px;">
            <div style="font-size:13px;font-weight:700;color:#0F2742;margin-bottom:8px;">🏢 Chamados por Setor</div>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFFFFF;border:1px solid #E2E8F0;border-radius:10px;overflow:hidden;">
              <tbody>${setoresRows}</tbody>
            </table>
          </td>
          <td width="50%" valign="top" style="padding:6px;">
            <div style="font-size:13px;font-weight:700;color:#0F2742;margin-bottom:8px;">📂 Chamados por Categoria</div>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFFFFF;border:1px solid #E2E8F0;border-radius:10px;overflow:hidden;">
              <tbody>${categoriasRows}</tbody>
            </table>
          </td>
        </tr>
      </table>
    </td>
  </tr>

  <tr><td style="padding:0 34px;"><hr style="border:none;border-top:1px solid #E2E8F0;margin:0;" /></td></tr>

  <!-- LISTA DE CHAMADOS CONCLUÍDOS (EM CARDS) -->
  <tr>
    <td style="padding:20px 34px 10px;">
      <div style="font-size:15px;font-weight:800;color:#15803D;margin-bottom:12px;">
        ✅ ${labelConcluidos} (${concluidosPeriodo})
      </div>
      ${concluidosCardsHtml}
    </td>
  </tr>

  <!-- LISTA DE CHAMADOS EM ANDAMENTO / PENDENTES (EM CARDS) -->
  <tr>
    <td style="padding:10px 34px 28px;">
      <div style="font-size:15px;font-weight:800;color:#B45309;margin-bottom:12px;">
        ⏳ Chamados em Andamento / Pendentes (${pendentes})
      </div>
      ${pendentesCardsHtml}
    </td>
  </tr>

  <!-- RODAPÉ -->
  <tr>
    <td style="padding:22px 36px;background:#0D1F33;border-top:3px solid #D4A84B;">
      <p style="margin:0;font-size:12px;color:#8BA7C4;text-align:center;line-height:1.6;">
        Relatório emitido pelo sistema <strong style="color:#E8C56E;">TI.CSL — Casa São Luiz</strong>.<br />
        Envio automático semanal toda Sexta-feira às ${process.env.REPORT_HOUR || "19:00"}.
      </p>
    </td>
  </tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

async function sendReportByMode(mode = "weekly") {
  const isWeekly = mode === "weekly";
  const label = isWeekly ? "Relatório Semanal" : "Relatório Diário";
  log(`📧 ${label}: iniciando coleta de dados...`);

  if (!BOSS_EMAIL) {
    log("[WARN] BOSS_EMAIL não configurado no .env — relatório cancelado");
    return { ok: false, error: "BOSS_EMAIL não configurado no .env" };
  }

  let data;
  try {
    data = await fetchReportData(mode);
    log(`[INFO] Dados coletados (${mode}): ${data.concluidosPeriodo} concluídos, ${data.pendentes} pendentes`);
  } catch (err) {
    log(`[ERROR] Erro ao coletar dados para o relatório: ${err.message}`);
    return { ok: false, error: `Erro ao coletar dados: ${err.message}` };
  }

  let html;
  try {
    html = buildEmailHtml(data);
  } catch (err) {
    log(`[ERROR] Erro ao gerar HTML do relatório: ${err.message}`);
    return { ok: false, error: `Erro ao gerar HTML: ${err.message}` };
  }

  let transporter;
  try {
    transporter = createTransporter();
    await transporter.verify();
    log("[OK] Conexão SMTP verificada com sucesso");
  } catch (err) {
    log(`[ERROR] Falha na conexão SMTP: ${err.message}`);
    return { ok: false, error: `Falha na conexão SMTP: ${err.message}` };
  }

  const periodoStr = labelPeriodo(isWeekly);

  try {
    const info = await transporter.sendMail({
      from: `"TI.CSL — Casa São Luiz" <${EMAIL_USER}>`,
      to: BOSS_EMAIL,
      subject: `📋 ${label} TI (${periodoStr}) — ✅ ${data.concluidosPeriodo} concluídos | ⏳ ${data.pendentes} em andamento`,
      html,
      text: [
        `${label.toUpperCase()} DE TI — CASA SÃO LUIZ (${periodoStr})`,
        `==========================================================`,
        `Abertos no período:    ${data.abertosPeriodo}`,
        `Concluídos no período: ${data.concluidosPeriodo}`,
        `Em aberto / Fila:      ${data.pendentes}`,
        `Urgentes pendentes:    ${data.urgentes}`,
        ``,
        `Este e-mail foi gerado pelo sistema TI.CSL.`,
      ].join("\n"),
    });
    log(`[OK] ${label} enviado para ${BOSS_EMAIL} — ID: ${info.messageId}`);
    return {
      ok: true,
      messageId: info.messageId,
      concluidosHoje: data.concluidosPeriodo,
      pendentes: data.pendentes,
    };
  } catch (err) {
    log(`[ERROR] Falha ao enviar e-mail: ${err.message}`);
    return { ok: false, error: `Falha ao enviar e-mail: ${err.message}` };
  }
}

async function sendDailyReport() {
  return sendReportByMode("daily");
}

async function sendWeeklyReport() {
  return sendReportByMode("weekly");
}

module.exports = { sendDailyReport, sendWeeklyReport, buildEmailHtml };


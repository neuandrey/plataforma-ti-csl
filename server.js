"use strict";

require("dotenv").config({ quiet: true });

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const net = require("net");
const zlib = require("zlib");
const { execFile } = require("child_process");
const { query, pool } = require("./db");
const { startCron } = require("./cron");
const { sendDailyReport, sendWeeklyReport } = require("./mailer");
const QRCode = require("qrcode");
const {
  getWhatsAppConfig,
  getTelegramConfig,
  getEvolutionState,
  getEvolutionConfig,
  fetchEvolutionGroups,
  saveWhatsAppConfigToEnv,
  normalizeWhatsAppNumber,
  registerEvolutionWebhook,
  sendWhatsAppMessage,
  sendTelegramMessage,
  sendWhatsAppReply,
  notifyNewTicket,
  notifyRequesterAssigned,
  notifyRequesterCompletion,
  notifySlaBreach,
  notifyEquipmentOffline,
  notifyEquipmentOnline,
  notifyDiskSpaceWarning,
  notifyBackupFailure,
  sendTestAlert,
} = require("./alerts");

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 1890;
// Escuta em todas as interfaces (0.0.0.0) para permitir acesso direto na rede local (Wi-Fi de smartphones)
// ou pode ser restrito via variável HOST no .env (ex: HOST=127.0.0.1)
const HOST = (process.env.HOST || "0.0.0.0").trim();
const PUBLIC_DIR = path.join(__dirname, "public");
const BACKUPS_DIR = path.join(__dirname, "backups");
const META_FILE = path.join(__dirname, "meta.json");
const DEBUG_COOKIES = process.env.DEBUG_COOKIES === "1";
const BI_API_KEY = (process.env.BI_API_KEY || "").trim();

try {
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
} catch {}

// LOG E DATAS
function log(msg) {
  const t = new Date().toLocaleTimeString("pt-BR", {
    hour12: false,
    timeZone: "America/Sao_Paulo",
  });
  console.log(`[${t}] ${msg}`);
}

function nowISO() {
  return new Date().toISOString();
}

function localDateISO(date = new Date()) {
  // Retorna YYYY-MM-DD no fuso de São Paulo (evita virada de dia às 21h UTC-3)
  return date.toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
}

// CATEGORIAS E PRIORIDADES (com persistência em meta.json)
const DEFAULT_CATEGORIES = [
  "Rede",
  "Impressora",
  "Hardware",
  "Software",
  "Acesso",
  "Email",
  "Telefonia",
  "Sistema Interno",
  "Infraestrutura",
  "Outros",
];
const DEFAULT_PRIORITIES = ["Baixa", "Média", "Alta", "Urgente"];
const DEFAULT_SECTORS = [
  "Administração",
  "Recepção",
  "RH",
  "Financeiro",
  "Contabilidade",
  "Enfermaria / Saúde",
  "Farmácia / Dispensário",
  "Almoxarifado",
  "Serviço Social",
  "Manutenção",
  "Diretoria",
  "TI",
  "Outros",
];
const DEFAULT_EQUIPMENT_TYPES = [
  "Computador",
  "Impressora",
  "Rede / Roteador",
  "Switch / Wi-Fi",
  "Servidor",
  "Câmera / DVR",
  "Nobreak",
  "Telefone",
  "Outros",
];

let CATEGORIES = [...DEFAULT_CATEGORIES];
let PRIORITIES = [...DEFAULT_PRIORITIES];
let SECTORS = [...DEFAULT_SECTORS];
let EQUIPMENT_TYPES = [...DEFAULT_EQUIPMENT_TYPES];
let ANNOUNCEMENT = {
  active: false,
  title: "",
  message: "",
  type: "warning",
  targetSector: "Todos",
  updatedAt: null,
  updatedBy: null,
};

function loadMetaFromDisk() {
  try {
    if (!fs.existsSync(META_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(META_FILE, "utf8"));
    if (Array.isArray(raw.categories) && raw.categories.length > 0) {
      CATEGORIES = raw.categories.map(c => String(c).trim()).filter(Boolean);
    }
    if (Array.isArray(raw.priorities) && raw.priorities.length > 0) {
      PRIORITIES = raw.priorities.map(p => String(p).trim()).filter(Boolean);
    }
    if (Array.isArray(raw.sectors) && raw.sectors.length > 0) {
      SECTORS = raw.sectors.map(s => String(s).trim()).filter(Boolean);
    }
    if (Array.isArray(raw.equipmentTypes) && raw.equipmentTypes.length > 0) {
      EQUIPMENT_TYPES = raw.equipmentTypes.map(t => String(t).trim()).filter(Boolean);
    }
    if (raw.announcement && typeof raw.announcement === "object") {
      ANNOUNCEMENT = {
        active: Boolean(raw.announcement.active),
        title: String(raw.announcement.title || "").trim(),
        message: String(raw.announcement.message || "").trim(),
        type: ["info", "warning", "danger"].includes(raw.announcement.type) ? raw.announcement.type : "warning",
        targetSector: String(raw.announcement.targetSector || "Todos").trim(),
        updatedAt: raw.announcement.updatedAt || null,
        updatedBy: raw.announcement.updatedBy || null,
      };
    }
  } catch (err) {
    log(`[WARN] Falha ao carregar meta.json (usando padrão): ${err.message}`);
  }
}

function saveMetaToDisk() {
  try {
    fs.writeFileSync(
      META_FILE,
      JSON.stringify(
        {
          categories: CATEGORIES,
          priorities: PRIORITIES,
          sectors: SECTORS,
          equipmentTypes: EQUIPMENT_TYPES,
          announcement: ANNOUNCEMENT,
        },
        null,
        2
      ),
      "utf8"
    );
  } catch (err) {
    log(`[WARN] Falha ao salvar meta.json: ${err.message}`);
  }
}

loadMetaFromDisk();

function stripAccents(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function normalizeCategory(c) {
  if (!c) return CATEGORIES.includes("Outros") ? "Outros" : (CATEGORIES[0] || "Outros");
  const target = stripAccents(c);
  const match = CATEGORIES.find(x => stripAccents(x) === target);
  return match || (CATEGORIES.includes("Outros") ? "Outros" : (CATEGORIES[0] || "Outros"));
}

function normalizePriority(p) {
  const defaultPrio = PRIORITIES.find(x => stripAccents(x) === "media") || PRIORITIES[0] || "Média";
  if (!p) return defaultPrio;
  const target = stripAccents(p);
  const match = PRIORITIES.find(x => stripAccents(x) === target);
  return match || defaultPrio;
}

function normalizeSector(s) {
  if (!s) return "";
  const raw = String(s).trim();
  if (!raw) return "";
  const target = stripAccents(raw);
  const match = SECTORS.find(x => stripAccents(x) === target);
  return match || raw.slice(0, 80);
}

function formatPriorityLabel(p) {
  if (!p) return "Média";
  if (stripAccents(p) === "media") return "Média";
  return p;
}

// USUÁRIOS E SENHAS
function normalizeUsername(username) {
  return String(username || "").normalize("NFC").trim();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })
    .toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  try {
    const [algo, salt, hash] = String(stored || "").split("$");
    if (algo !== "scrypt" || !salt || !hash) return false;
    const test = crypto
      .scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })
      .toString("hex");
    const a = Buffer.from(hash, "hex");
    const b = Buffer.from(test, "hex");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

async function lookupUser(rawUsername) {
  if (typeof rawUsername !== "string") return { user: null };
  const needle = normalizeUsername(rawUsername).toLowerCase();
  if (!needle) return { user: null };

  const { rows } = await query(
    `SELECT id, username, password_hash, role
       FROM users
      WHERE lower(username) = $1
        AND active = TRUE
      LIMIT 1`,
    [needle]
  );
  if (!rows.length) return { user: null };
  const row = rows[0];
  return {
    user: {
      id: row.id,
      username: row.username,
      role: row.role,
      passwordHash: row.password_hash,
    },
  };
}

// RATE LIMIT DE LOGIN (HÍBRIDO: POR USUÁRIO E POR IP - ANTI-PASSWORD SPRAYING)
const loginAttempts = new Map();
const loginIpAttempts = new Map();
const MAX_ATTEMPTS = 5;
const BLOCK_DURATION = 5 * 60 * 1000;
const MAX_IP_LOGIN_ATTEMPTS = 10;
const IP_LOGIN_BLOCK_DURATION = 15 * 60 * 1000;

function checkLoginLimit(username, clientIp = null) {
  const now = Date.now();
  if (clientIp) {
    const ipEntry = loginIpAttempts.get(clientIp);
    if (ipEntry) {
      if (ipEntry.blockedUntil > now) {
        const remaining = Math.ceil((ipEntry.blockedUntil - now) / 1000);
        return {
          allowed: false,
          message: `IP bloqueado temporariamente por excesso de tentativas de login. Tente novamente em ${remaining}s.`,
        };
      }
      if (ipEntry.blockedUntil !== 0 && ipEntry.blockedUntil <= now) {
        loginIpAttempts.delete(clientIp);
      }
    }
  }

  const entry = loginAttempts.get(username);
  if (!entry) return { allowed: true };

  if (entry.blockedUntil > now) {
    const remaining = Math.ceil((entry.blockedUntil - now) / 1000);
    return {
      allowed: false,
      message: `Usuário bloqueado temporariamente. Tente novamente em ${remaining}s.`,
    };
  }
  if (entry.blockedUntil !== 0 && entry.blockedUntil <= now) {
    loginAttempts.delete(username);
  }
  return { allowed: true };
}

function recordFailedLogin(username, clientIp = null) {
  const now = Date.now();
  const entry = loginAttempts.get(username) || { count: 0, blockedUntil: 0, lastAt: now };
  entry.count += 1;
  entry.lastAt = now;
  if (entry.count >= MAX_ATTEMPTS) {
    entry.blockedUntil = now + BLOCK_DURATION;
    entry.count = 0;
    log(`[SEC] Login bloqueado por excesso de tentativas no usuário: ${username}`);
    notifySecurityIntrusionAlert({
      title: "Bloqueio de Força Bruta (Login)",
      attackerIp: clientIp || "Desconhecido",
      target: `Usuário: ${username}`,
      reason: `${MAX_ATTEMPTS} tentativas consecutivas de senha incorreta (bloqueado por 5 min)`,
    }).catch(() => {});
  }
  loginAttempts.set(username, entry);

  if (clientIp) {
    const ipEntry = loginIpAttempts.get(clientIp) || { count: 0, blockedUntil: 0, lastAt: now };
    ipEntry.count += 1;
    ipEntry.lastAt = now;
    if (ipEntry.count >= MAX_IP_LOGIN_ATTEMPTS) {
      ipEntry.blockedUntil = now + IP_LOGIN_BLOCK_DURATION;
      ipEntry.count = 0;
      log(`[SEC] IP bloqueado por Password Spraying / Força Bruta: ${clientIp}`);
      notifySecurityIntrusionAlert({
        title: "Bloqueio de IP por Password Spraying",
        attackerIp: clientIp,
        target: `Múltiplas contas (última: ${username})`,
        reason: `${MAX_IP_LOGIN_ATTEMPTS} falhas de login originadas do mesmo IP (quarentena de 15 min)`,
      }).catch(() => {});
    }
    loginIpAttempts.set(clientIp, ipEntry);
  }
}

function clearLoginAttempts(username, clientIp = null) {
  loginAttempts.delete(username);
  if (clientIp) loginIpAttempts.delete(clientIp);
}

// Limpeza periódica de memória do rate limit
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of loginAttempts.entries()) {
    if (val.blockedUntil < now && now - (val.lastAt || 0) > BLOCK_DURATION * 2) {
      loginAttempts.delete(key);
    }
  }
  for (const [key, val] of loginIpAttempts.entries()) {
    if (val.blockedUntil < now && now - (val.lastAt || 0) > IP_LOGIN_BLOCK_DURATION * 2) {
      loginIpAttempts.delete(key);
    }
  }
}, 10 * 60 * 1000).unref();

// MINI-WAF INTERNO, AUTO-IP JAIL, HONEYPOTS & ANTI-CSRF
const wafBannedIps = new Map(); // ip -> { bannedUntil, reason, path, hits, bannedAt }
const wafAlertCooldown = new Map(); // ip -> timestamp
const WAF_BAN_DURATION_MS = 30 * 60 * 1000; // 30 minutos de quarentena por IP infrator
const WAF_ALERT_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutos entre alertas WhatsApp para o mesmo IP

const WAF_HONEYPOT_REGEX = /^\/(\.env|\.git|\.aws|\.ssh|wp-admin|wp-login\.php|wp-config\.php|xmlrpc\.php|phpmyadmin|pma|myadmin|admin\.php|config\.php|shell\.php|eval-stdin\.php|vendor\/phpunit|actuator|etc\/passwd|proc\/self)/i;
const WAF_PAYLOAD_REGEX = /(\.\.\/|\.\.\\|%2e%2e%2f|%2e%2e\/|\bunion\s+all\s+select\b|\bunion\s+select\b|<script\b|%3cscript\b|javascript:\s*alert|\bexec\s*\(\s*xp_cmdshell|\/etc\/passwd|\bwaitfor\s+delay\b)/i;

async function notifySecurityIntrusionAlert({ title, attackerIp, target, reason }) {
  try {
    const key = `${attackerIp || "unknown"}:${title}`;
    const now = Date.now();
    const lastAlert = wafAlertCooldown.get(key) || 0;
    if (now - lastAlert < WAF_ALERT_COOLDOWN_MS) return;
    wafAlertCooldown.set(key, now);

    const waCfg = getWhatsAppConfig ? getWhatsAppConfig() : null;
    if (waCfg && waCfg.enabled && sendWhatsAppMessage) {
      const msg = [
        `🛡️ *ALERTA DE SEGURANÇA — TI.CSL*`,
        ``,
        `🚨 *Evento:* ${title}`,
        `🌐 *IP de Origem:* \`${attackerIp || "Desconhecido"}\``,
        `🎯 *Alvo:* \`${target || "-"}\``,
        `📋 *Detalhes:* ${reason}`,
        `🕒 *Horário:* ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
      ].join("\n");
      await sendWhatsAppMessage(msg);
    }
  } catch (err) {
    log(`[WARN] Falha ao enviar alerta WhatsApp do Mini-WAF: ${err.message}`);
  }
}

function getEffectiveAttackerIp(req) {
  const socketIp = sanitizeIp(req.socket && req.socket.remoteAddress);
  const isLocal = socketIp === "127.0.0.1" || socketIp === "::1";
  if (isLocal && req.headers["x-simulated-attacker-ip"]) {
    const simIp = sanitizeIp(req.headers["x-simulated-attacker-ip"]);
    if (simIp) return simIp;
  }
  return getClientIp(req) || socketIp || "unknown";
}

function checkWafRequest(req, res, pathname) {
  const now = Date.now();
  const attackerIp = getEffectiveAttackerIp(req);

  // 1. Verifica se o IP já está na Quarentena (IP Jail)
  const existingBan = wafBannedIps.get(attackerIp);
  if (existingBan) {
    if (existingBan.bannedUntil > now) {
      existingBan.hits += 1;
      const remainingMin = Math.max(1, Math.ceil((existingBan.bannedUntil - now) / 60000));
      json(res, 403, {
        error: `Acesso bloqueado pelo Mini-WAF TI.CSL. Este endereço IP está em quarentena temporária (${remainingMin} min restantes).`,
        code: "WAF_IP_JAIL",
      });
      return false;
    }
    wafBannedIps.delete(attackerIp);
  }

  // 2. Verifica Honeypot Traps ou Assinaturas de Exploit na URL/Query
  const rawUrl = String(req.url || "");
  let decodedUrl = rawUrl;
  try {
    decodedUrl = decodeURIComponent(rawUrl);
  } catch {}

  const isHoneypot = WAF_HONEYPOT_REGEX.test(pathname);
  const isPayloadAttack = WAF_PAYLOAD_REGEX.test(rawUrl) || WAF_PAYLOAD_REGEX.test(decodedUrl);

  if (isHoneypot || isPayloadAttack) {
    const attackType = isHoneypot ? "HONEYPOT_TRAP" : "EXPLOIT_SIGNATURE";
    // Coloca o IP em quarentena por 30 minutos (exceto loopback direto sem header de simulação para não travar proxy local)
    const socketIp = sanitizeIp(req.socket && req.socket.remoteAddress);
    const shouldJailIp = Boolean(req.headers["x-simulated-attacker-ip"]) || (attackerIp !== "127.0.0.1" && attackerIp !== "::1" && attackerIp !== socketIp) || (attackerIp !== "127.0.0.1" && attackerIp !== "::1");
    if (shouldJailIp) {
      wafBannedIps.set(attackerIp, {
        bannedAt: now,
        bannedUntil: now + WAF_BAN_DURATION_MS,
        reason: attackType,
        path: pathname,
        hits: 1,
      });
    }

    log(`[MINI-WAF] Intrusão bloqueada (${attackType}): IP=${attackerIp} URL=${rawUrl.slice(0, 120)}`);
    logAudit(req, {
      category: "SECURITY",
      action: "SECURITY_WAF_BLOCKED",
      targetIp: attackerIp,
      details: {
        attackType,
        method: req.method,
        url: rawUrl.slice(0, 200),
        jailed: shouldJailIp,
        userAgent: String(req.headers["user-agent"] || "").slice(0, 140),
      },
      status: "BLOCKED",
    });

    notifySecurityIntrusionAlert({
      title: isHoneypot ? "Armadilha Honeypot Acionada" : "Tentativa de Exploit Bloqueada (WAF)",
      attackerIp,
      target: `${req.method} ${rawUrl.slice(0, 100)}`,
      reason: `Assinatura ${attackType} interceptada. IP colocado em quarentena automática por 30 minutos.`,
    }).catch(() => {});

    json(res, 403, {
      error: "Tentativa de varredura ou intrusão detectada e bloqueada pelo Mini-WAF TI.CSL.",
      code: "WAF_BLOCKED",
      attackType,
    });
    return false;
  }

  return true;
}

function checkCsrfOrigin(req, res, pathname, method) {
  if (!["POST", "PUT", "DELETE", "PATCH"].includes(method)) return true;
  // Rotas autenticadas por Token de Máquina (Header) não usam cookie de navegador
  if (pathname.startsWith("/api/agent/") || pathname.startsWith("/webhooks/") || pathname.startsWith("/bi/")) {
    return true;
  }

  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;
  if (!originHeader && !refererHeader) {
    // Requisições diretas de backend/CLI sem Origin/Referer são permitidas (navegadores sempre enviam Origin em POST/DELETE cross-origin)
    return true;
  }

  const expectedHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").trim().toLowerCase();
  if (!expectedHost) return true;

  const expectedHostname = expectedHost.split(":")[0];
  const candidateUrlStr = originHeader || refererHeader;

  try {
    const parsedOrigin = new URL(candidateUrlStr);
    const originHost = parsedOrigin.host.toLowerCase();
    const originHostname = parsedOrigin.hostname.toLowerCase();

    // Permite correspondência exata de host ou correspondência de hostname na mesma máquina/LAN
    if (originHost === expectedHost || originHostname === expectedHostname) {
      return true;
    }
    // Permite equivalência local (localhost <-> 127.0.0.1)
    const localAliases = new Set(["localhost", "127.0.0.1", "::1"]);
    if (localAliases.has(originHostname) && localAliases.has(expectedHostname)) {
      return true;
    }
  } catch {
    // Se Origin/Referer estiver malformado, bloqueia por precaução
  }

  const attackerIp = getEffectiveAttackerIp(req);
  log(`[ANTI-CSRF] Requisição Cross-Origin bloqueada: Origin=${candidateUrlStr} -> Host=${expectedHost} (${method} ${pathname})`);
  logAudit(req, {
    category: "SECURITY",
    action: "CSRF_BLOCKED",
    targetIp: attackerIp,
    details: {
      method,
      pathname,
      origin: candidateUrlStr,
      expectedHost,
    },
    status: "BLOCKED",
  });

  json(res, 403, {
    error: "Requisição bloqueada pela proteção Anti-CSRF (Origem externa não autorizada).",
    code: "CSRF_ORIGIN_MISMATCH",
  });
  return false;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, ban] of wafBannedIps.entries()) {
    if (ban.bannedUntil <= now) wafBannedIps.delete(ip);
  }
  for (const [k, ts] of wafAlertCooldown.entries()) {
    if (now - ts > WAF_ALERT_COOLDOWN_MS * 2) wafAlertCooldown.delete(k);
  }
}, 5 * 60 * 1000).unref();

// RATE LIMIT DO PORTAL PÚBLICO (ANTI-SPAM POR IP)
const publicTicketHits = new Map();
const PUBLIC_WINDOW_MS = 5 * 60 * 1000; // 5 minutos
const PUBLIC_MAX_TICKETS = 8; // máx 8 chamados por IP a cada 5 min

function checkPublicRateLimit(ip) {
  const key = String(ip || "unknown");
  const now = Date.now();
  const recent = (publicTicketHits.get(key) || []).filter(ts => now - ts < PUBLIC_WINDOW_MS);
  if (recent.length >= PUBLIC_MAX_TICKETS) {
    return false;
  }
  recent.push(now);
  publicTicketHits.set(key, recent);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, list] of publicTicketHits.entries()) {
    const valid = list.filter(ts => now - ts < PUBLIC_WINDOW_MS);
    if (!valid.length) publicTicketHits.delete(key);
    else publicTicketHits.set(key, valid);
  }
}, 10 * 60 * 1000).unref();

// TEMPO REAL - SERVER-SENT EVENTS (SSE)
const sseClients = new Set();

function broadcastTaskUpdate(type = "tasks_changed", payload = {}) {
  const dataStr = JSON.stringify({ type, at: Date.now(), ...payload });
  const msg = `event: task_update\ndata: ${dataStr}\n\n`;
  for (const clientRes of sseClients) {
    try {
      clientRes.write(msg);
    } catch {
      sseClients.delete(clientRes);
    }
  }
}

// Central de Ações Rápidas & Telemetria CSL
const CSL_AGENT_TOKEN = (process.env.CSL_AGENT_TOKEN || "").trim();
const RUSTDESK_DEFAULT_PASSWORD = (process.env.RUSTDESK_DEFAULT_PASSWORD || "").trim();
const cslAgentRegistry = new Map(); // ip/hostname/rustdeskId -> telemetry
const cslPendingCommands = new Map(); // commandId -> pending command
const rogueDevicesMap = new Map(); // ip -> { ip, latencyMs, firstSeen, lastSeen }
const agentAuthFailCooldown = new Map(); // ip -> { lastLoggedAt, suppressedCount }
const AGENT_AUTH_LOG_COOLDOWN_MS = 30 * 60 * 1000; // 30 min anti-flood na trilha de auditoria por IP
let cslCommandSeq = 0;

function logAgentAuthFailureThrottled(req, detailMsg) {
  const ip = getClientIp(req) || "unknown";
  const now = Date.now();
  const prev = agentAuthFailCooldown.get(ip);
  if (prev && now - prev.lastLoggedAt < AGENT_AUTH_LOG_COOLDOWN_MS) {
    prev.suppressedCount += 1;
    return;
  }
  const extraSuppressed = prev && prev.suppressedCount > 0 ? ` (${prev.suppressedCount} tentativas repetidas suprimidas nos últimos 30m)` : "";
  agentAuthFailCooldown.set(ip, { lastLoggedAt: now, suppressedCount: 0 });
  logAudit(req, {
    category: "SECURITY",
    action: "AGENT_AUTH_FAILED",
    targetIp: ip,
    details: `${detailMsg}${extraSuppressed}`,
    status: "FAILURE",
  });
}

// Trilha de Auditoria Imutável
async function logAudit(reqOrContext, { category, action, targetId, targetIp, details, status = "SUCCESS" } = {}) {
  try {
    let username = "sistema";
    let userId = null;
    let clientIp = null;

    if (reqOrContext) {
      if (reqOrContext.session) {
        username = reqOrContext.session.username || username;
        userId = reqOrContext.session.user_id || reqOrContext.session.userId || reqOrContext.session.id || null;
      }
      if (reqOrContext.headers || reqOrContext.socket) {
        clientIp = getClientIp(reqOrContext);
      }
      if (reqOrContext.username) username = reqOrContext.username;
      if (reqOrContext.user_id || reqOrContext.userId) userId = reqOrContext.user_id || reqOrContext.userId;
      if (reqOrContext.clientIp) clientIp = reqOrContext.clientIp;
    }

    const detStr = typeof details === "object" ? JSON.stringify(details) : (details ? String(details) : null);

    await query(
      `INSERT INTO audit_logs (created_at, user_id, username, client_ip, category, action, target_id, target_ip, details, status)
       VALUES (NOW(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [userId, username, clientIp, category, action, targetId ? String(targetId) : null, targetIp ? String(targetIp) : null, detStr, status]
    );
  } catch (err) {
    // Registro assíncrono não-bloqueante
    console.error("⚠️ [AUDIT] Falha ao registrar log:", err.message);
  }
}

function findAgentForEquipment(eq) {
  if (!eq) return null;
  const cleanIp = (eq.ip || "").trim();
  const cleanAnydesk = (eq.anydesk || "").replace(/\s+/g, "").trim();
  const cleanName = (eq.name || "").trim().toLowerCase();

  // 1. Busca direta no mapa por IP ou RustDesk ID
  if (cleanIp && cslAgentRegistry.has(cleanIp)) return cslAgentRegistry.get(cleanIp);
  if (cleanAnydesk && cslAgentRegistry.has(cleanAnydesk)) return cslAgentRegistry.get(cleanAnydesk);

  // 2. Busca iterativa por qualquer correspondência
  for (const [k, v] of cslAgentRegistry.entries()) {
    if (cleanIp && v.ip === cleanIp) return v;
    if (cleanAnydesk && v.rustdeskId && v.rustdeskId === cleanAnydesk) return v;
    if (cleanAnydesk && v.hostname && v.hostname.toLowerCase() === cleanAnydesk.toLowerCase()) return v;
    if (v.hostname && (cleanName.includes(v.hostname.toLowerCase()) || v.hostname.toLowerCase().includes(cleanName))) return v;
  }
  return null;
}

function broadcastQuickAction(payload = {}) {
  const dataStr = JSON.stringify({ at: Date.now(), ...payload });
  const msg = `event: quick_action\ndata: ${dataStr}\n\n`;
  for (const clientRes of sseClients) {
    try {
      clientRes.write(msg);
    } catch {
      sseClients.delete(clientRes);
    }
  }
}

function broadcastNocPing(payload = {}) {
  const dataStr = JSON.stringify({ at: Date.now(), ...payload });
  const msg = `event: noc_ping\ndata: ${dataStr}\n\n`;
  for (const clientRes of sseClients) {
    try {
      clientRes.write(msg);
    } catch {
      sseClients.delete(clientRes);
    }
  }
}

setInterval(() => {
  for (const clientRes of sseClients) {
    try {
      clientRes.write(`: ping ${Date.now()}\n\n`);
    } catch {
      sseClients.delete(clientRes);
    }
  }
}, 25000).unref();

// SESSÕES
const SESSION_DURATION = 8 * 60 * 60 * 1000; // 8 horas
const COOKIE_NAME = "session_id";

async function createSession(user) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_DURATION);
  await query(
    `INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)`,
    [token, user.id, expiresAt]
  );
  return token;
}

async function getSession(req) {
  if (DEBUG_COOKIES) log(`🍪 Cookie: ${req.headers.cookie || "nenhum"}`);
  const raw = req.headers.cookie || "";
  if (!raw) return null;

  const cookies = {};
  raw.split(";").forEach(c => {
    const [k, ...v] = c.trim().split("=");
    if (k) cookies[k.trim()] = v.join("=").trim();
  });

  const token = cookies[COOKIE_NAME];
  if (!token) return null;

  const { rows } = await query(
    `SELECT s.token, s.expires_at,
            u.id AS user_id, u.username, u.role, u.active
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token = $1
      LIMIT 1`,
    [token]
  );
  if (!rows.length) return null;
  const row = rows[0];

  const now = Date.now();
  const exp = new Date(row.expires_at).getTime();

  if (!row.active || now > exp) {
    await query(`DELETE FROM sessions WHERE token = $1`, [token]).catch(() => {});
    return null;
  }

  return {
    token: row.token,
    userId: row.user_id,
    username: row.username,
    role: row.role,
    expiresAt: exp,
  };
}

async function destroySession(token) {
  if (!token) return;
  await query(`DELETE FROM sessions WHERE token = $1`, [token]).catch(() => {});
}

async function cleanupExpiredSessions() {
  try {
    const res = await query(`DELETE FROM sessions WHERE expires_at < NOW()`);
    if (res.rowCount > 0) {
      log(`🧹 ${res.rowCount} sessão(ões) expirada(s) removida(s) do banco.`);
    }
  } catch (err) {
    log(`[WARN] Erro ao limpar sessões expiradas: ${err.message}`);
  }
}

// Limpa sessões expiradas no boot e a cada 1 hora
setTimeout(cleanupExpiredSessions, 5000).unref();
setInterval(cleanupExpiredSessions, 60 * 60 * 1000).unref();

function isSecureRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const xfp = req.headers["x-forwarded-proto"];
  return typeof xfp === "string" && xfp.split(",")[0].trim().toLowerCase() === "https";
}

function buildSessionCookie(token, req) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    "HttpOnly",
    "Path=/",
    `Max-Age=${Math.floor(SESSION_DURATION / 1000)}`,
    "SameSite=Lax",
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

// MIDDLEWARES RBAC
function requireAuth(session, res) {
  if (!session) {
    json(res, 401, { error: "Sessão expirada. Faça login novamente." });
    return false;
  }
  return true;
}

function requireRole(session, res, role) {
  if (!requireAuth(session, res)) return false;
  if (session.role !== role) {
    json(res, 403, { error: "Acesso negado. Permissão insuficiente." });
    return false;
  }
  return true;
}

function requireAnyRole(session, res, roles) {
  if (!requireAuth(session, res)) return false;
  if (!roles.includes(session.role)) {
    json(res, 403, { error: "Acesso negado. Permissão insuficiente." });
    return false;
  }
  return true;
}

function requireOwnerOrAdmin(session, res, taskOwner) {
  if (!requireAuth(session, res)) return false;
  if (
    session.role !== "admin" &&
    session.username.toLowerCase() !== String(taskOwner || "").toLowerCase()
  ) {
    json(res, 403, {
      error: "Acesso negado. Apenas o responsável pelo chamado ou um admin pode realizar esta ação.",
    });
    return false;
  }
  return true;
}

// AUTENTICAÇÃO DE API KEY PARA BI
function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkBiAuth(req, res) {
  if (!BI_API_KEY) {
    json(res, 503, {
      error: "BI_API_KEY não configurada no servidor. Adicione ao .env e reinicie.",
    });
    return false;
  }
  const headerKey = req.headers["x-bi-key"] || "";
  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const queryKey = urlObj.searchParams.get("api_key") || "";
  const provided = String(headerKey || queryKey).trim();

  if (!provided || !safeEqualString(provided, BI_API_KEY)) {
    log(`[SEC] BI: tentativa de acesso com chave inválida`);
    json(res, 401, {
      error: "Chave de API inválida ou ausente. Use o header X-BI-Key ou ?api_key=CHAVE.",
    });
    return false;
  }
  return true;
}

// HTTP HELPERS
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogg": "video/ogg",
  ".crt": "application/x-x509-ca-cert",
};

const UPLOADS_DIR = path.join(PUBLIC_DIR, "uploads");
try {
  if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
} catch {}

function verifyMediaMagicBytes(buffer, mediaKind, ext) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    const err = new Error("Arquivo corrompido ou muito pequeno (assinatura binária incompleta).");
    err.code = "INVALID_MAGIC_BYTES";
    throw err;
  }

  // 1. Bloqueio explícito de executáveis e scripts disfarçados (Windows PE/EXE 'MZ', Linux ELF, PHP/JS/HTML/Shell)
  const isExeMz = buffer[0] === 0x4d && buffer[1] === 0x5a; // 'MZ'
  const isElf = buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46; // '\x7FELF'
  const headText = buffer.subarray(0, Math.min(buffer.length, 160)).toString("utf8");
  const isScriptPayload = /^\s*(<\?php|<script\b|<!doctype\s+html|<html\b|#!\/bin\/|powershell\b|cmd\.exe\b)/i.test(headText);

  if (isExeMz || isElf || isScriptPayload) {
    const err = new Error("Segurança TI.CSL: Arquivo executável ou script malicioso camuflado detectado pelos Magic Bytes e bloqueado.");
    err.code = "MALICIOUS_MAGIC_BYTES";
    throw err;
  }

  // 2. Verificação de Assinaturas Binárias Reais (Magic Numbers) de Imagens e Vídeos
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;

  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

  const isGif =
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61;

  const isWebp =
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP";

  const boxType = buffer.subarray(4, 8).toString("ascii");
  const isMp4OrMov = ["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"].includes(boxType);

  const isWebm =
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3;

  const isOgg = buffer.subarray(0, 4).toString("ascii") === "OggS";

  const validImage = isPng || isJpeg || isGif || isWebp;
  const validVideo = isMp4OrMov || isWebm || isOgg;

  if (mediaKind === "image" && !validImage) {
    const err = new Error(`Assinatura binária (Magic Bytes) inválida para imagem (.${ext}). Envie apenas PNG, JPEG, GIF ou WEBP autênticos.`);
    err.code = "INVALID_MAGIC_BYTES";
    throw err;
  }

  if (mediaKind === "video" && !validVideo) {
    const err = new Error(`Assinatura binária (Magic Bytes) inválida para vídeo (.${ext}). Envie apenas MP4, WEBM, MOV ou OGG autênticos.`);
    err.code = "INVALID_MAGIC_BYTES";
    throw err;
  }

  if (!validImage && !validVideo) {
    const err = new Error("Assinatura binária (Magic Bytes) desconhecida ou não permitida.");
    err.code = "INVALID_MAGIC_BYTES";
    throw err;
  }

  return true;
}

function saveAttachmentToDisk(dataUrl, reqOrContext = null) {
  if (!dataUrl || typeof dataUrl !== "string") return { url: null, type: null };
  const match = dataUrl.match(/^data:((image|video)\/([a-zA-Z0-9.+-]+));base64,(.+)$/);
  if (!match) {
    throw new Error("Formato de arquivo inválido. Envie uma imagem ou vídeo válido.");
  }
  const mediaKind = match[2].toLowerCase(); // 'image' | 'video'
  const rawSub = match[3].toLowerCase();
  const base64Data = match[4];

  const extMap = {
    jpeg: "jpg",
    jpg: "jpg",
    png: "png",
    webp: "webp",
    gif: "gif",
    mp4: "mp4",
    webm: "webm",
    quicktime: "mov",
    ogg: "ogg",
  };
  const ext = extMap[rawSub] || (mediaKind === "video" ? "mp4" : "jpg");
  const buffer = Buffer.from(base64Data, "base64");
  if (buffer.length > 15 * 1024 * 1024) {
    throw new Error("O arquivo anexado excede o limite de 15MB.");
  }

  // Inspeção de Magic Bytes (Assinatura Binária Real) em memória ANTES de tocar no disco
  try {
    verifyMediaMagicBytes(buffer, mediaKind, ext);
  } catch (magicErr) {
    log(`[MAGIC BYTES] Upload bloqueado (.${ext}, ${buffer.length} bytes): ${magicErr.message}`);
    logAudit(reqOrContext, {
      category: "SECURITY",
      action: "UPLOAD_MALICIOUS_BLOCKED",
      details: {
        mediaKind,
        declaredExt: ext,
        sizeBytes: buffer.length,
        headHex: buffer.subarray(0, 12).toString("hex"),
        reason: magicErr.message,
      },
      status: "BLOCKED",
    });
    throw magicErr;
  }

  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }
  const filename = `anexo_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.${ext}`;
  const fullPath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(fullPath, buffer);
  return { url: `/uploads/${filename}`, type: mediaKind };
}

const NO_CACHE_HEADERS = {
  "Cache-Control": "no-cache, no-store, must-revalidate",
  Pragma: "no-cache",
  Expires: "0",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-XSS-Protection": "1; mode=block",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https: http:; media-src 'self' data: blob:; connect-src 'self' https: http: ws: wss:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
};

const COMPRESSIBLE_EXT = new Set([".html", ".css", ".js", ".json", ".svg"]);

function serveStatic(res, filePath, extraHeaders = {}, req = null) {
  const ext = path.extname(filePath).toLowerCase();
  const ct = MIME[ext] || "application/octet-stream";
  fs.stat(filePath, (statErr, stat) => {
    if (statErr || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      return res.end("Arquivo não encontrado");
    }

    const range = req && req.headers && req.headers.range;
    if (range && ct.startsWith("video/")) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10) || 0;
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      if (start >= stat.size || end >= stat.size) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": ct,
        ...SECURITY_HEADERS,
        ...extraHeaders,
      });
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
        return res.end("Arquivo não encontrado");
      }

      const acceptEnc = (req && req.headers && req.headers["accept-encoding"]) || "";
      if (COMPRESSIBLE_EXT.has(ext) && data.length > 1024 && acceptEnc.includes("gzip")) {
        zlib.gzip(data, (gzErr, compressed) => {
          if (gzErr) {
            res.writeHead(200, { "Content-Type": ct, ...SECURITY_HEADERS, ...extraHeaders });
            return res.end(data);
          }
          res.writeHead(200, {
            "Content-Type": ct,
            "Content-Encoding": "gzip",
            Vary: "Accept-Encoding",
            ...SECURITY_HEADERS,
            ...extraHeaders,
          });
          res.end(compressed);
        });
        return;
      }

      res.writeHead(200, {
        "Content-Type": ct,
        "Accept-Ranges": "bytes",
        ...SECURITY_HEADERS,
        ...extraHeaders,
      });
      res.end(data);
    });
  });
}

function resolveStatic(relPath) {
  try {
    const decoded = decodeURIComponent(relPath);
    const resolved = path.resolve(PUBLIC_DIR, decoded);
    if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
      return null;
    }
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  } catch {
    return null;
  }
  return null;
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const MAX_BYTES = 25 * 1024 * 1024; // 25 MB (para imagens e vídeos em base64)

    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        req.destroy();
        reject(new Error("Arquivo muito grande (máximo 15MB)."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("JSON inválido no corpo da requisição."));
      }
    });
    req.on("error", reject);
  });
}

function json(res, status, data, extra = {}) {
  const corsHeaders = res._isBiRoute
    ? {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-BI-Key",
        ...SECURITY_HEADERS,
      }
    : {
        ...SECURITY_HEADERS,
      };
  const payloadStr = JSON.stringify(data);
  const buf = Buffer.from(payloadStr, "utf8");
  const acceptEnc = (res._reqAcceptEncoding || "");

  if (buf.length > 1024 && acceptEnc.includes("gzip")) {
    zlib.gzip(buf, (err, compressed) => {
      if (err) {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...corsHeaders, ...extra });
        return res.end(buf);
      }
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        Vary: "Accept-Encoding",
        ...corsHeaders,
        ...extra,
      });
      res.end(compressed);
    });
    return;
  }

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders,
    ...extra,
  });
  res.end(buf);
}

function redirect(res, location, extra = {}) {
  res.writeHead(302, { Location: location, ...extra });
  res.end();
}

function sanitizeIp(value) {
  const ip = String(value || "").trim().replace(/^::ffff:/i, "");
  return net.isIP(ip) ? ip : null;
}

function getClientIp(req) {
  const socketIp = sanitizeIp(req.socket && req.socket.remoteAddress);
  // Só confia nos cabeçalhos de proxy quando a conexão vem do próprio servidor (Nginx local)
  const fromLocalProxy = socketIp === "127.0.0.1" || socketIp === "::1";
  if (fromLocalProxy) {
    const realIp = sanitizeIp(req.headers["x-real-ip"]);
    if (realIp) return realIp;
    const fwd = sanitizeIp(String(req.headers["x-forwarded-for"] || "").split(",")[0]);
    if (fwd) return fwd;
  }
  return socketIp;
}

function getSystemLanIp() {
  try {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name]) {
        if (
          net.family === "IPv4" &&
          !net.internal &&
          !net.address.startsWith("127.") &&
          !net.address.startsWith("100.") && // Ignora Tailscale VPN
          !net.address.startsWith("169.254.") // Ignora link-local
        ) {
          return net.address;
        }
      }
    }
  } catch {}
  return null;
}

function getQrBaseUrl(req) {
  // 1. Variável explícita no .env tem prioridade máxima (ex: QR_BASE_URL=http://SEU_IP_SERVIDOR:1890)
  const customUrl = (process.env.QR_BASE_URL || process.env.PUBLIC_PORTAL_URL || "").trim();
  if (customUrl) {
    return customUrl.replace(/\/+$/, "");
  }

  // 2. Tenta obter o host da requisição (incluindo IP Tailscale 100.x ou domínio público)
  const reqHost = (req.headers["x-forwarded-host"] || req.headers.host || "").trim();
  const reqProto = (req.headers["x-forwarded-proto"] || "http").trim();

  const isLocalhost = reqHost.includes("localhost") || reqHost.startsWith("127.");
  const isInternalHost = reqHost.includes(".csl") || reqHost.includes(".local");

  // Se for um IP de rede local, Tailscale (100.x) ou domínio público acessível
  if (reqHost && !isLocalhost && !isInternalHost) {
    return `${reqProto}://${reqHost}`;
  }

  // 3. Fallback inteligente: detecta automaticamente o IPv4 da LAN do servidor
  const lanIp = getSystemLanIp();
  if (lanIp) {
    const portSuffix = PORT && PORT !== 80 && PORT !== 443 ? `:${PORT}` : "";
    return `http://${lanIp}${portSuffix}`;
  }

  // 4. Fallback local padrão
  return `http://127.0.0.1:${PORT || 1890}`;
}

// MONITORAMENTO PREVENTIVO DE DISCO & BACKUPS (NOC INFRA)
function getDiskUsage() {
  try {
    const rootPath = process.platform === "win32" ? process.cwd().slice(0, 3) : "/";
    const s = fs.statfsSync(rootPath);
    const total = s.bsize * s.blocks;
    const free = s.bsize * s.bfree;
    const available = s.bsize * s.bavail;
    const used = total - free;
    const usedPercent = total > 0 ? Number(((used / total) * 100).toFixed(1)) : 0;
    return {
      ok: true,
      totalBytes: total,
      freeBytes: free,
      availBytes: available,
      usedBytes: used,
      usedPercent,
      totalGb: (total / (1024 * 1024 * 1024)).toFixed(1),
      freeGb: (available / (1024 * 1024 * 1024)).toFixed(1),
      usedGb: (used / (1024 * 1024 * 1024)).toFixed(1),
      isWarning: usedPercent >= 85,
      isCritical: usedPercent >= 90,
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      usedPercent: 0,
      totalGb: "0.0",
      freeGb: "0.0",
      usedGb: "0.0",
      isWarning: false,
      isCritical: false,
    };
  }
}

function getStorageHealth() {
  const disk = getDiskUsage();
  let backupStatus = {
    healthy: true,
    lastBackupAt: null,
    lastBackupName: null,
    lastBackupSizeKb: null,
    hoursSinceLastBackup: null,
    backupsCount: 0,
    warning: null,
  };

  try {
    if (fs.existsSync(BACKUPS_DIR)) {
      const files = fs
        .readdirSync(BACKUPS_DIR)
        .filter(f => f.startsWith("backup_ti_csl_") && (f.endsWith(".json.gz") || f.endsWith(".json")))
        .map(f => {
          const stat = fs.statSync(path.join(BACKUPS_DIR, f));
          return { name: f, sizeBytes: stat.size, mtimeMs: stat.mtimeMs, updatedAt: stat.mtime.toISOString() };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      backupStatus.backupsCount = files.length;
      if (files.length > 0) {
        const latest = files[0];
        backupStatus.lastBackupName = latest.name;
        backupStatus.lastBackupAt = latest.updatedAt;
        backupStatus.lastBackupSizeKb = (latest.sizeBytes / 1024).toFixed(1);
        const hoursAgo = Number(((Date.now() - latest.mtimeMs) / (1000 * 60 * 60)).toFixed(1));
        backupStatus.hoursSinceLastBackup = hoursAgo;

        if (hoursAgo > 26) {
          backupStatus.healthy = false;
          backupStatus.warning = `Último backup salvo há ${hoursAgo} horas (esperado diário).`;
        }
      } else {
        backupStatus.healthy = false;
        backupStatus.warning = "Nenhum arquivo de backup encontrado na pasta /backups.";
      }
    }
  } catch (err) {
    backupStatus.healthy = false;
    backupStatus.warning = `Erro ao inspecionar backups: ${err.message}`;
  }

  return {
    disk,
    backup: backupStatus,
    checkedAt: nowISO(),
  };
}

let lastDiskAlertTs = 0;
let lastBackupWarnTs = 0;
const DISK_ALERT_COOLDOWN_MS = 3 * 60 * 60 * 1000; // Alerta de disco a cada 3 horas se persistir

async function checkPreventiveDiskAndBackupAlerts() {
  try {
    const health = getStorageHealth();
    const now = Date.now();

    // 1. Alerta Preventivo de Disco (WhatsApp/Telegram da TI)
    if (health.disk && (health.disk.isCritical || health.disk.usedPercent >= 85)) {
      if (now - lastDiskAlertTs > DISK_ALERT_COOLDOWN_MS) {
        lastDiskAlertTs = now;
        log(`[NOC WATCHDOG] Alerta preventivo de disco disparado: ${health.disk.usedPercent}% usado (${health.disk.freeGb} GB livres restantes)`);
        await notifyDiskSpaceWarning(health.disk).catch(err => {
          log(`[WARN] Falha ao enviar alerta de disco via WhatsApp: ${err.message}`);
        });
      }
    }

    // 2. Alerta Preventivo de Backup Ausente > 26h
    if (health.backup && !health.backup.healthy && health.backup.warning) {
      if (now - lastBackupWarnTs > 12 * 60 * 60 * 1000) {
        lastBackupWarnTs = now;
        log(`[NOC WATCHDOG] Alerta preventivo de backup disparado: ${health.backup.warning}`);
        await notifyBackupFailure(health.backup.warning).catch(err => {
          log(`[WARN] Falha ao enviar alerta de backup via WhatsApp: ${err.message}`);
        });
      }
    }
  } catch (err) {
    log(`[WARN] Erro na checagem preventiva de disco/backup: ${err.message}`);
  }
}

// DB - AUTO-MIGRATION & HISTÓRICO E TASKS
async function ensureDbColumns() {
  try {
    await query(`
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS requester VARCHAR(120);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sector VARCHAR(80);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS attachment_url TEXT;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS attachment_type VARCHAR(20);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS requester_ip VARCHAR(60);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS requester_phone VARCHAR(30);
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS csat_rating SMALLINT;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS csat_comment TEXT;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sla_warned_at TIMESTAMPTZ;
      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS status_note TEXT;

      CREATE TABLE IF NOT EXISTS equipments (
        id         BIGSERIAL PRIMARY KEY,
        name       VARCHAR(120) NOT NULL,
        sector     VARCHAR(80)  NOT NULL DEFAULT 'Outros',
        type       VARCHAR(50)  NOT NULL DEFAULT 'Computador',
        ip         VARCHAR(80),
        anydesk    VARCHAR(80),
        notes      TEXT,
        is_critical BOOLEAN      DEFAULT FALSE,
        port       INTEGER,
        pings_total INT          DEFAULT 0,
        pings_success INT        DEFAULT 0,
        fail_count INT          DEFAULT 0,
        last_notified_status VARCHAR(20) DEFAULT 'online',
        last_seen_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_by VARCHAR(120)
      );

      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS is_critical BOOLEAN DEFAULT FALSE;
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS port INTEGER;
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS pings_total INT DEFAULT 0;
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS pings_success INT DEFAULT 0;
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS fail_count INT DEFAULT 0;
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS last_notified_status VARCHAR(20) DEFAULT 'online';
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS parent_id BIGINT;
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS latency_history TEXT DEFAULT '[]';
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS schedule_mode VARCHAR(20) DEFAULT '24x7';
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS work_start VARCHAR(10) DEFAULT '07:00';
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS work_end VARCHAR(10) DEFAULT '19:00';
      ALTER TABLE equipments ADD COLUMN IF NOT EXISTS work_days VARCHAR(30) DEFAULT '1,2,3,4,5';

      CREATE TABLE IF NOT EXISTS equipment_outages (
        id               BIGSERIAL PRIMARY KEY,
        equipment_id     BIGINT NOT NULL REFERENCES equipments(id) ON DELETE CASCADE,
        started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ended_at         TIMESTAMPTZ,
        duration_seconds INT,
        reason           TEXT DEFAULT 'Sem resposta ao ping ICMP',
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_eq_outages_eq_id ON equipment_outages (equipment_id);
      CREATE INDEX IF NOT EXISTS idx_eq_outages_started ON equipment_outages (started_at DESC);

      CREATE INDEX IF NOT EXISTS idx_tasks_status_closure ON tasks (status, closure_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_created_at     ON tasks (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_completed_at   ON tasks (completed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_csat_rating    ON tasks (csat_rating);
      CREATE INDEX IF NOT EXISTS idx_tasks_sla            ON tasks (status, priority, sla_warned_at, created_at);
      CREATE INDEX IF NOT EXISTS idx_task_history_task_id ON task_history (task_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at  ON sessions (expires_at);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id           BIGSERIAL PRIMARY KEY,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        user_id      BIGINT,
        username     VARCHAR(120),
        client_ip    VARCHAR(60),
        category     VARCHAR(40) NOT NULL,
        action       VARCHAR(80) NOT NULL,
        target_id    VARCHAR(80),
        target_ip    VARCHAR(60),
        details      TEXT,
        status       VARCHAR(20) NOT NULL DEFAULT 'SUCCESS'
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_category   ON audit_logs (category);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_username   ON audit_logs (username);
    `);
    log("[OK] Schema do banco, tabela equipments e índices de performance verificados.");
  } catch (err) {
    log(`[WARN] Aviso ao verificar schema do banco: ${err.message}`);
  }
}

// BACKUP AUTOMÁTICO DIÁRIO & PING DE REDE
async function buildFullBackupPayload() {
  const [tasksRes, histRes, closuresRes, eqRes, usersRes] = await Promise.all([
    query(`SELECT * FROM tasks ORDER BY id ASC`),
    query(`SELECT * FROM task_history ORDER BY id ASC`),
    query(`SELECT * FROM day_closures ORDER BY id ASC`),
    query(`SELECT * FROM equipments ORDER BY id ASC`),
    query(`SELECT id, username, role, active, created_at FROM users ORDER BY id ASC`),
  ]);
  return {
    backup_meta: {
      system: "TI.CSL — Casa São Luiz",
      generated_at: nowISO(),
      counts: {
        tasks: tasksRes.rows.length,
        history: histRes.rows.length,
        closures: closuresRes.rows.length,
        equipments: eqRes.rows.length,
        users: usersRes.rows.length,
      },
    },
    meta_config: {
      categories: CATEGORIES,
      priorities: PRIORITIES,
      sectors: SECTORS,
      equipmentTypes: EQUIPMENT_TYPES,
    },
    users: usersRes.rows,
    equipments: eqRes.rows,
    day_closures: closuresRes.rows,
    tasks: tasksRes.rows,
    task_history: histRes.rows,
  };
}

async function saveAutoBackupToDisk(forceNewName = false) {
  try {
    if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    const payload = await buildFullBackupPayload();
    const dateTag = localDateISO();
    const timeSuffix = forceNewName ? `_${Date.now()}` : "";
    const fileName = `backup_ti_csl_${dateTag}${timeSuffix}.json.gz`;
    const fullPath = path.join(BACKUPS_DIR, fileName);
    const gzBuffer = zlib.gzipSync(Buffer.from(JSON.stringify(payload, null, 2), "utf8"));
    fs.writeFileSync(fullPath, gzBuffer);

    // Mantém os últimos 10 backups em disco
    const allFiles = fs
      .readdirSync(BACKUPS_DIR)
      .filter(f => f.startsWith("backup_ti_csl_") && f.endsWith(".json.gz"))
      .map(f => ({ name: f, mtime: fs.statSync(path.join(BACKUPS_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);

    for (const old of allFiles.slice(10)) {
      try {
        fs.unlinkSync(path.join(BACKUPS_DIR, old.name));
      } catch {}
    }

    log(`[DB] Backup salvo em disco: ${fileName} (${(gzBuffer.length / 1024).toFixed(1)} KB)`);
    return { ok: true, fileName, sizeBytes: gzBuffer.length };
  } catch (err) {
    log(`[WARN] Falha ao gerar backup automático: ${err.message}`);
    notifyBackupFailure(err.message).catch(() => {});
    return { ok: false, error: err.message };
  }
}

// Executa um backup automático 15s após o boot e depois a cada 24h
setTimeout(() => saveAutoBackupToDisk(false), 15000).unref();
setInterval(() => saveAutoBackupToDisk(false), 24 * 60 * 60 * 1000).unref();

// MANUTENÇÃO E OTIMIZAÇÃO AUTOMÁTICA DO POSTGRESQL (VACUUM ANALYZE + RETENÇÃO)
const AUDIT_RETENTION_DAYS = Math.max(7, parseInt(process.env.AUDIT_RETENTION_DAYS || "90", 10) || 90);
const OUTAGES_RETENTION_DAYS = Math.max(30, parseInt(process.env.OUTAGES_RETENTION_DAYS || "180", 10) || 180);
let lastDbMaintenanceInfo = null;

async function runDatabaseMaintenance(triggeredBy = "sistema-auto-03h30") {
  const startMs = Date.now();
  try {
    const beforeSizeRes = await query(`SELECT pg_database_size(current_database()) AS db_bytes`);
    const beforeBytes = parseInt(beforeSizeRes.rows[0]?.db_bytes || 0, 10);

    // 1. Limpa logs de auditoria mais antigos que AUDIT_RETENTION_DAYS
    const delAuditOld = await query(
      `DELETE FROM audit_logs WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
      [AUDIT_RETENTION_DAYS]
    );

    // 2. Limpa spam acumulado de AGENT_AUTH_FAILED mantendo apenas os últimos 10 registros para histórico
    const delAgentSpam = await query(`
      DELETE FROM audit_logs
       WHERE action = 'AGENT_AUTH_FAILED'
         AND id NOT IN (
           SELECT id FROM audit_logs
            WHERE action = 'AGENT_AUTH_FAILED'
            ORDER BY id DESC
            LIMIT 10
         )
    `);

    // 3. Limpa quedas de equipamentos já encerradas mais antigas que OUTAGES_RETENTION_DAYS
    const delOutagesOld = await query(
      `DELETE FROM equipment_outages WHERE ended_at IS NOT NULL AND ended_at < NOW() - ($1::int * INTERVAL '1 day')`,
      [OUTAGES_RETENTION_DAYS]
    );

    // 4. Limpa sessões expiradas
    const delSessions = await query(`DELETE FROM sessions WHERE expires_at < NOW()`);

    // 5. Executa VACUUM ANALYZE nas tabelas principais para desfragmentar índices e atualizar estatísticas do planejador
    const coreTables = [
      "tasks",
      "task_history",
      "day_closures",
      "equipments",
      "equipment_outages",
      "audit_logs",
      "sessions",
    ];
    for (const tbl of coreTables) {
      await query(`VACUUM ANALYZE ${tbl}`);
    }

    const afterSizeRes = await query(`SELECT pg_database_size(current_database()) AS db_bytes`);
    const afterBytes = parseInt(afterSizeRes.rows[0]?.db_bytes || 0, 10);
    const durationMs = Math.max(1, Date.now() - startMs);

    const removedAudit = (delAuditOld.rowCount || 0) + (delAgentSpam.rowCount || 0);
    const removedOutages = delOutagesOld.rowCount || 0;
    const removedSessions = delSessions.rowCount || 0;

    lastDbMaintenanceInfo = {
      ok: true,
      ranAt: nowISO(),
      triggeredBy,
      durationMs,
      beforeSizeMb: (beforeBytes / (1024 * 1024)).toFixed(2) + " MB",
      afterSizeMb: (afterBytes / (1024 * 1024)).toFixed(2) + " MB",
      removed: {
        auditLogs: removedAudit,
        outages: removedOutages,
        expiredSessions: removedSessions,
      },
      retentionDays: {
        auditLogs: AUDIT_RETENTION_DAYS,
        outages: OUTAGES_RETENTION_DAYS,
      },
    };

    log(
      `[DB] Manutenção PostgreSQL concluída em ${durationMs}ms (${triggeredBy}): VACUUM ANALYZE executado | Removidos: ${removedAudit} logs auditoria, ${removedOutages} quedas antigas, ${removedSessions} sessões expiradas | Tamanho: ${lastDbMaintenanceInfo.afterSizeMb}`
    );

    await logAudit(null, {
      username: triggeredBy,
      category: "OPERATIONS",
      action: "DB_MAINTENANCE",
      details: `VACUUM ANALYZE concluído (${durationMs}ms). Logs removidos: ${removedAudit}, Quedas antigas: ${removedOutages}, Sessões expiradas: ${removedSessions}. Tamanho atual: ${lastDbMaintenanceInfo.afterSizeMb}.`,
      status: "SUCCESS",
    });

    return lastDbMaintenanceInfo;
  } catch (err) {
    log(`[WARN] Erro na manutenção do PostgreSQL: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function getFolderStats(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return { files: 0, bytes: 0, list: [] };
    const entries = fs.readdirSync(dirPath);
    let totalBytes = 0;
    const list = [];
    for (const name of entries) {
      const full = path.join(dirPath, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          totalBytes += st.size;
          list.push({ name, sizeBytes: st.size, updatedAt: new Date(st.mtimeMs).toISOString() });
        }
      } catch {}
    }
    list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    return { files: list.length, bytes: totalBytes, list };
  } catch {
    return { files: 0, bytes: 0, list: [] };
  }
}

function pingHostOnce(rawHost) {
  return new Promise(resolve => {
    const clean = String(rawHost || "").trim();
    if (!/^[a-zA-Z0-9.-]+$/.test(clean)) {
      return resolve({ online: false, latencyMs: null });
    }
    const isWin = process.platform === "win32";
    const args = isWin ? ["-n", "1", "-w", "1000", clean] : ["-c", "1", "-W", "1", clean];
    const start = Date.now();
    execFile("ping", args, { timeout: 2200 }, (err, stdout) => {
      if (err) {
        return resolve({ online: false, latencyMs: null });
      }
      const out = String(stdout || "");
      const m = out.match(/(?:time|tempo)[=<]\s*([\d.]+)\s*ms/i);
      const latencyMs = m ? Math.max(1, Math.round(parseFloat(m[1]))) : Math.max(1, Date.now() - start);
      resolve({ online: true, latencyMs });
    });
  });
}

function checkTcpPort(rawHost, rawPort, timeoutMs = 1500) {
  return new Promise(resolve => {
    const port = parseInt(rawPort, 10);
    if (!port || port <= 0 || port > 65535) {
      return resolve({ open: false, latencyMs: null, error: "Porta inválida" });
    }
    const cleanHost = String(rawHost || "").trim();
    if (!/^[a-zA-Z0-9.-]+$/.test(cleanHost)) {
      return resolve({ open: false, latencyMs: null, error: "Host inválido" });
    }
    const start = Date.now();
    const socket = new net.Socket();
    let done = false;

    const cleanup = () => {
      if (!done) {
        done = true;
        socket.destroy();
      }
    };

    socket.setTimeout(timeoutMs);

    socket.on("connect", () => {
      const latencyMs = Math.max(1, Date.now() - start);
      cleanup();
      resolve({ open: true, latencyMs });
    });

    socket.on("timeout", () => {
      cleanup();
      resolve({ open: false, latencyMs: null, error: "Timeout" });
    });

    socket.on("error", err => {
      cleanup();
      resolve({ open: false, latencyMs: null, error: err.code || err.message });
    });

    try {
      socket.connect(port, cleanHost);
    } catch (e) {
      cleanup();
      resolve({ open: false, latencyMs: null, error: e.message });
    }
  });
}

function isDeviceInWorkingHours(eq, date = new Date()) {
  const mode = String(eq.schedule_mode || eq.scheduleMode || "24x7").toLowerCase().trim();
  if (mode === "24x7") return true;

  try {
    const spDateStr = date.toLocaleString("en-US", { timeZone: "America/Sao_Paulo" });
    const spDate = new Date(spDateStr);
    const day = spDate.getDay(); // 0 = Dom, 1 = Seg, ..., 6 = Sab
    const isoDay = day === 0 ? 7 : day; // 1 = Seg ... 7 = Dom

    const rawDays = String(eq.work_days || eq.workDays || "1,2,3,4,5");
    const workDays = rawDays.split(",").map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
    if (workDays.length > 0 && !workDays.includes(isoDay)) {
      return false;
    }

    const curMinutes = spDate.getHours() * 60 + spDate.getMinutes();
    const [startH, startM] = String(eq.work_start || eq.workStart || "07:00").split(":").map(Number);
    const [endH, endM] = String(eq.work_end || eq.workEnd || "19:00").split(":").map(Number);

    const startTotal = (startH || 0) * 60 + (startM || 0);
    const endTotal = (endH || 0) * 60 + (endM || 0);

    if (endTotal >= startTotal) {
      return curMinutes >= startTotal && curMinutes <= endTotal;
    } else {
      return curMinutes >= startTotal || curMinutes <= endTotal;
    }
  } catch {
    return true;
  }
}

// Utilitário de Fila Throttled Anti-Flood (Protege Firewall & IDS)
async function runWithPacing(items, concurrencyLimit = 3, delayBetweenMs = 40, fn) {
  if (!items || items.length === 0) return [];
  const results = [];
  const queue = [...items];
  const workers = Array.from({ length: Math.min(concurrencyLimit, items.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      const res = await fn(item);
      results.push(res);
      if (delayBetweenMs > 0 && queue.length > 0) {
        await new Promise(r => setTimeout(r, delayBetweenMs));
      }
    }
  });
  await Promise.all(workers);
  return results;
}

let lastEquipmentsPingCache = null;
let lastEquipmentsPingTime = 0;
const PING_CACHE_TTL_MS = 15000; // 15s de cache protetor anti-flood

async function performEquipmentsPing(options = {}) {
  const { isBackground = false, force = false } = options;
  const now = Date.now();
  if (!force && lastEquipmentsPingCache && (now - lastEquipmentsPingTime < PING_CACHE_TTL_MS)) {
    return lastEquipmentsPingCache;
  }

  const { rows } = await query(`
    SELECT id, name, sector, type, ip, anydesk, notes, port,
           is_critical AS "isCritical",
           parent_id AS "parentId",
           latency_history AS "latencyHistory",
           COALESCE(pings_total, 0) AS "pingsTotal",
           COALESCE(pings_success, 0) AS "pingsSuccess",
           COALESCE(fail_count, 0) AS "failCount",
           COALESCE(last_notified_status, 'online') AS "lastNotifiedStatus",
           last_seen_at AS "lastSeenAt",
           COALESCE(schedule_mode, '24x7') AS "scheduleMode",
           COALESCE(work_start, '07:00') AS "workStart",
           COALESCE(work_end, '19:00') AS "workEnd",
           COALESCE(work_days, '1,2,3,4,5') AS "workDays"
      FROM equipments
     WHERE ip IS NOT NULL AND TRIM(ip) <> ''
  `);

  const results = {};
  const list = [];

  // Checagem inteligente com proteção anti-flood e consciência de agente CSL
  await runWithPacing(rows, 3, 40, async row => {
    const hasPort = row.port && Number(row.port) > 0;
    const agent = findAgentForEquipment(row);
    const isAgentRecent = agent && (Date.now() - (agent.lastSeen || 0) < 180000); // 3 minutos

    let pingStatus = { online: false, latencyMs: null };
    let portStatus = null;
    let isOnline = false;
    let latencyMs = null;

    if (isAgentRecent) {
      // 1. Agente CSL enviando telemetria: dispensa ping ICMP (Zero risco de bloqueio de firewall)
      isOnline = true;
      latencyMs = 1;
      pingStatus = { online: true, latencyMs: 1 };
      if (hasPort) {
        portStatus = { open: true, latencyMs: 1 };
      }
    } else {
      // 2. Se tem porta TCP configurada, sonda a porta TCP primeiro
      if (hasPort) {
        portStatus = await checkTcpPort(row.ip, row.port, 1200);
      }

      // 3. Ping ICMP controlado (se porta aberta confirmou, dispensa ping ICMP; senão pinga com timeout baixo)
      if (portStatus && portStatus.open) {
        isOnline = true;
        latencyMs = portStatus.latencyMs != null ? portStatus.latencyMs : 2;
        pingStatus = { online: true, latencyMs };
      } else {
        pingStatus = await pingHostOnce(row.ip);
        isOnline = hasPort
          ? (pingStatus.online || Boolean(portStatus && portStatus.open))
          : pingStatus.online;
        latencyMs = pingStatus.latencyMs != null
          ? pingStatus.latencyMs
          : (portStatus && portStatus.latencyMs != null ? portStatus.latencyMs : null);
      }
    }

    const newTotal = Number(row.pingsTotal || 0) + 1;
    const newSuccess = Number(row.pingsSuccess || 0) + (isOnline ? 1 : 0);
    const uptimePercent = newTotal > 0 ? Math.round((newSuccess / newTotal) * 100) : (isOnline ? 100 : 0);
    const newFailCount = isOnline ? 0 : (Number(row.failCount || 0) + 1);

    // Verificação de Turno / Expediente (Silenciamento Inteligente)
    const inSchedule = isDeviceInWorkingHours(row);
    const offDuty = !isOnline && !inSchedule;

    // Histórico dos últimos 10 pings para o gráfico Sparkline
    let hist = [];
    try {
      hist = Array.isArray(row.latencyHistory)
        ? row.latencyHistory
        : (typeof row.latencyHistory === "string" ? JSON.parse(row.latencyHistory || "[]") : []);
    } catch {}
    hist.push(isOnline ? latencyMs : null);
    if (hist.length > 10) hist = hist.slice(-10);

    // ⏱ Controle de Histórico de Incidentes & MTTR (equipment_outages)
    if (isOnline) {
      await query(
        `UPDATE equipment_outages
            SET ended_at = NOW(),
                duration_seconds = GREATEST(1, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
          WHERE equipment_id = $1 AND ended_at IS NULL`,
        [row.id]
      ).catch(() => {});
    } else if (!offDuty && newFailCount >= 2) {
      const { rows: openOutages } = await query(
        `SELECT id FROM equipment_outages WHERE equipment_id = $1 AND ended_at IS NULL LIMIT 1`,
        [row.id]
      ).catch(() => ({ rows: [] }));
      if (!openOutages.length) {
        const reasonMsg = hasPort && portStatus && !portStatus.open
          ? `Porta TCP ${row.port} inacessível`
          : "Sem resposta ao ping ICMP";
        await query(
          `INSERT INTO equipment_outages (equipment_id, started_at, reason)
           VALUES ($1, NOW(), $2)`,
          [row.id, reasonMsg]
        ).catch(() => {});
      }
    }

    const item = {
      id: Number(row.id),
      name: row.name,
      sector: row.sector,
      type: row.type,
      ip: row.ip,
      port: row.port ? Number(row.port) : null,
      portOpen: portStatus ? portStatus.open : null,
      portLatencyMs: portStatus ? portStatus.latencyMs : null,
      isCritical: Boolean(row.isCritical),
      parentId: row.parentId ? Number(row.parentId) : null,
      scheduleMode: row.scheduleMode,
      workStart: row.workStart,
      workEnd: row.workEnd,
      workDays: row.workDays,
      inSchedule,
      offDuty,
      online: isOnline,
      alive: isOnline,
      latencyMs: latencyMs,
      uptimePercent,
      pingsTotal: newTotal,
      pingsSuccess: newSuccess,
      failCount: newFailCount,
      lastNotifiedStatus: row.lastNotifiedStatus || "online",
      latencyHistory: hist,
      lastSeenAt: isOnline ? nowISO() : row.lastSeenAt,
    };

    results[row.id] = item;
    list.push(item);
  });

  // Mapeia quais equipamentos estão offline
  const offlineIds = new Set(list.filter(item => !item.online).map(item => item.id));

  // Avaliação do Watchdog com Árvore de Dependência e Silenciamento por Expediente
  for (const row of rows) {
    const item = results[row.id];
    if (!item || !row.isCritical) continue;

    const isParentOffline = row.parentId && offlineIds.has(Number(row.parentId));

    if (!item.online) {
      if (item.offDuty) {
        // Silenciamento noturno / fora de expediente: não incomoda por WhatsApp
        continue;
      }

      if (isParentOffline) {
        log(`🌲 [NOC DEPENDÊNCIA] Alerta para "${row.name}" (#${row.id}) suprimido pois o dispositivo pai #${row.parentId} está offline.`);
        continue;
      }

      if (item.failCount >= 2 && item.lastNotifiedStatus !== "offline") {
        try {
          const dependents = rows.filter(r => Number(r.parentId) === Number(row.id));
          await notifyEquipmentOffline({
            ...row,
            dependentsCount: dependents.length,
            dependentsList: dependents.map(d => d.name),
          }, item.latencyMs);
          item.lastNotifiedStatus = "offline";
          log(`[NOC WATCHDOG] Alerta WhatsApp disparado: Equipamento crítico "${row.name}" (${row.ip}) está OFFLINE!`);
        } catch (err) {
          log(`[WARN] Falha ao enviar alerta WhatsApp de equipamento offline: ${err.message}`);
        }
      }
    } else {
      if (item.lastNotifiedStatus === "offline") {
        try {
          await notifyEquipmentOnline(row, item.latencyMs);
          item.lastNotifiedStatus = "online";
          log(`[NOC WATCHDOG] Alerta WhatsApp disparado: Equipamento crítico "${row.name}" (${row.ip}) RECUPERADO (Online)!`);
        } catch (err) {
          log(`[WARN] Falha ao enviar alerta WhatsApp de equipamento recuperado: ${err.message}`);
        }
      }
    }
  }

  // Persiste métricas e histórico no banco
  await Promise.all(
    list.map(item =>
      query(
        `UPDATE equipments
            SET pings_total = $1,
                pings_success = $2,
                fail_count = $3,
                last_notified_status = $4,
                latency_history = $5,
                last_seen_at = CASE WHEN $6::boolean THEN NOW() ELSE last_seen_at END
          WHERE id = $7`,
        [item.pingsTotal, item.pingsSuccess, item.failCount, item.lastNotifiedStatus, JSON.stringify(item.latencyHistory), item.online, item.id]
      ).catch(() => {})
    )
  );

  const payload = { results, list, checkedAt: nowISO(), systemStorage: getStorageHealth() };
  lastEquipmentsPingCache = payload;
  lastEquipmentsPingTime = Date.now();

  // Se executou em segundo plano, avisa todos os navegadores abertos via SSE
  if (isBackground) {
    broadcastNocPing(payload);
  }

  return payload;
}

let nocWatchdogTimer = null;
function startNocWatchdogDaemon() {
  log("[NOC WATCHDOG 24/7] Vigilância contínua anti-flood ativada (ciclos de 90s, Push SSE).");
  setTimeout(() => {
    performEquipmentsPing({ isBackground: true, force: true }).catch(err => {
      log(`[WARN] Erro no 1º ciclo de Watchdog NOC: ${err.message}`);
    });
    checkPreventiveDiskAndBackupAlerts().catch(err => {
      log(`[WARN] Erro na checagem inicial de disco/backup: ${err.message}`);
    });
    nocWatchdogTimer = setInterval(async () => {
      try {
        await performEquipmentsPing({ isBackground: true, force: true });
        await checkPreventiveDiskAndBackupAlerts();
      } catch (err) {
        log(`[WARN] Erro no ciclo de Watchdog NOC 24/7: ${err.message}`);
      }
    }, 90000);
    if (nocWatchdogTimer && nocWatchdogTimer.unref) nocWatchdogTimer.unref();
  }, 8000);
}

async function attachHistoryToTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return tasks;

  const taskIds = tasks.map(t => t.id);
  const { rows: histRows } = await query(
    `SELECT task_id AS "taskId",
            at,
            by_username AS "by",
            action,
            text
       FROM task_history
      WHERE task_id = ANY($1::bigint[])
      ORDER BY task_id, at ASC, id ASC`,
    [taskIds]
  );

  const map = new Map();
  for (const h of histRows) {
    const key = String(h.taskId);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({
      at: h.at,
      by: h.by,
      action: h.action,
      text: h.text,
    });
  }

  for (const t of tasks) {
    t.priority = formatPriorityLabel(t.priority);
    t.history = map.get(String(t.id)) || [];
    const assignHist = [...t.history].reverse().find(h => h.action === "assign");
    t.assignedTo = t.assignedTo || (assignHist ? assignHist.by : null);
  }
  return tasks;
}

async function dbListActiveTasks() {
  const { rows } = await query(`
    SELECT
      t.id,
      t.title,
      t.description,
      t.category,
      t.priority,
      t.requester,
      t.sector,
      (t.status = 'done') AS done,
      t.created_at       AS "createdAt",
      t.created_by       AS "createdBy",
      t.updated_at       AS "updatedAt",
      t.updated_by       AS "updatedBy",
      t.completed_at     AS "completedAt",
      t.completed_by     AS "completedBy",
      t.resolution_text  AS "resolutionText",
      t.resolution_image AS "resolutionImage",
      t.attachment_url   AS "attachmentUrl",
      t.attachment_type  AS "attachmentType",
      t.requester_ip     AS "requesterIp",
      t.requester_phone  AS "requesterPhone",
      t.csat_rating      AS "csatRating",
      t.csat_comment     AS "csatComment",
      t.sla_warned_at    AS "slaWarnedAt",
      t.status_note      AS "statusNote"
    FROM tasks t
    WHERE t.status IN ('open', 'done')
      AND t.closure_id IS NULL
    ORDER BY
      CASE t.priority
        WHEN 'Urgente' THEN 0
        WHEN 'Alta'    THEN 1
        WHEN 'Média'   THEN 2
        WHEN 'Media'   THEN 2
        ELSE 3
      END,
      t.id DESC
  `);
  return attachHistoryToTasks(rows);
}

async function dbListDeletedTasks() {
  const { rows } = await query(`
    SELECT
      t.id,
      t.title,
      t.description,
      t.category,
      t.priority,
      t.requester,
      t.sector,
      (t.status = 'done') AS done,
      t.created_at       AS "createdAt",
      t.created_by       AS "createdBy",
      t.updated_at       AS "updatedAt",
      t.updated_by       AS "updatedBy",
      t.completed_at     AS "completedAt",
      t.completed_by     AS "completedBy",
      t.resolution_text  AS "resolutionText",
      t.resolution_image AS "resolutionImage",
      t.attachment_url   AS "attachmentUrl",
      t.attachment_type  AS "attachmentType",
      t.requester_ip     AS "requesterIp",
      t.requester_phone  AS "requesterPhone",
      t.csat_rating      AS "csatRating",
      t.csat_comment     AS "csatComment",
      t.sla_warned_at    AS "slaWarnedAt",
      t.status_note      AS "statusNote",
      t.deleted_at       AS "deletedAt",
      t.deleted_by       AS "deletedBy",
      t.deleted_reason   AS "deletedReason"
    FROM tasks t
    WHERE t.status = 'deleted'
    ORDER BY t.deleted_at DESC NULLS LAST, t.id DESC
  `);
  return attachHistoryToTasks(rows);
}

async function dbInsertTask({ title, description, category, priority, requester, sector, attachmentUrl, attachmentType, requesterIp, requesterPhone, username }) {
  const createdAt = nowISO();
  const cleanReq = requester ? String(requester).trim().slice(0, 120) : null;
  const cleanSec = sector ? normalizeSector(sector) : null;
  const validIp = sanitizeIp(requesterIp);
  const cleanPhone = requesterPhone ? normalizeWhatsAppNumber(requesterPhone) : null;

  const { rows } = await query(
    `INSERT INTO tasks (title, description, category, priority, requester, sector, attachment_url, attachment_type, requester_ip, requester_phone, status, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'open', $11, $12)
     RETURNING id, created_at, created_by`,
    [title, description, category, priority, cleanReq, cleanSec, attachmentUrl || null, attachmentType || null, validIp, cleanPhone, createdAt, username]
  );

  const extraInfo = [
    cleanSec ? `Setor: ${cleanSec}` : "",
    cleanReq ? `Solicitante: ${cleanReq}` : "",
    cleanPhone ? `WhatsApp: ${cleanPhone}` : "",
    validIp ? `IP: ${validIp}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const histText = `Chamado aberto — ${category} / ${priority}${extraInfo ? ` (${extraInfo})` : ""}.`;
  await query(
    `INSERT INTO task_history (task_id, at, by_username, action, text)
     VALUES ($1, $2, $3, $4, $5)`,
    [rows[0].id, rows[0].created_at, username, "create", histText]
  );

  return {
    id: rows[0].id,
    title,
    description,
    category,
    priority: formatPriorityLabel(priority),
    requester: cleanReq,
    sector: cleanSec,
    attachmentUrl: attachmentUrl || null,
    attachmentType: attachmentType || null,
    requesterIp: validIp,
    requesterPhone: cleanPhone,
    csatRating: null,
    csatComment: null,
    slaWarnedAt: null,
    statusNote: null,
    done: false,
    createdAt: rows[0].created_at,
    createdBy: rows[0].created_by,
    updatedAt: null,
    updatedBy: null,
    completedAt: null,
    completedBy: null,
    resolutionText: null,
    resolutionImage: null,
    history: [
      {
        at: rows[0].created_at,
        by: username,
        action: "create",
        text: histText,
      },
    ],
  };
}

async function dbUpdateTaskEdit({ id, username, changes }) {
  const { rows } = await query(
    `SELECT id, title, description, category, priority, requester, sector, status,
            created_at AS "createdAt", created_by AS "createdBy",
            updated_at AS "updatedAt", updated_by AS "updatedBy",
            completed_at AS "completedAt", completed_by AS "completedBy",
            resolution_text AS "resolutionText", resolution_image AS "resolutionImage"
       FROM tasks
      WHERE id = $1 AND status != 'deleted'
      LIMIT 1`,
    [id]
  );
  if (!rows.length) return null;
  const current = rows[0];

  const fields = [];
  const params = [];
  let idx = 1;
  const historyParts = [];

  if (changes.title !== undefined && changes.title !== current.title) {
    fields.push(`title = $${idx++}`);
    params.push(changes.title);
    historyParts.push(`título: "${current.title}" → "${changes.title}"`);
  }
  if (changes.description !== undefined && changes.description !== current.description) {
    fields.push(`description = $${idx++}`);
    params.push(changes.description);
    historyParts.push("descrição alterada");
  }
  if (changes.category !== undefined && changes.category !== current.category) {
    fields.push(`category = $${idx++}`);
    params.push(changes.category);
    historyParts.push(`categoria: ${current.category} → ${changes.category}`);
  }
  if (changes.priority !== undefined && stripAccents(changes.priority) !== stripAccents(current.priority)) {
    fields.push(`priority = $${idx++}`);
    params.push(changes.priority);
    historyParts.push(`prioridade: ${formatPriorityLabel(current.priority)} → ${formatPriorityLabel(changes.priority)}`);
  }
  if (changes.requester !== undefined && (changes.requester || null) !== (current.requester || null)) {
    fields.push(`requester = $${idx++}`);
    params.push(changes.requester || null);
    historyParts.push(`solicitante: "${current.requester || "-"}" → "${changes.requester || "-"}"`);
  }
  if (changes.sector !== undefined && (changes.sector || null) !== (current.sector || null)) {
    fields.push(`sector = $${idx++}`);
    params.push(changes.sector || null);
    historyParts.push(`setor: "${current.sector || "-"}" → "${changes.sector || "-"}"`);
  }

  if (!fields.length) {
    current.done = current.status === "done";
    const [withHist] = await attachHistoryToTasks([current]);
    return withHist;
  }

  const updatedAt = nowISO();
  fields.push(`updated_at = $${idx++}`);
  params.push(updatedAt);
  fields.push(`updated_by = $${idx++}`);
  params.push(username);
  params.push(id);

  const { rows: updatedRows } = await query(
    `UPDATE tasks
        SET ${fields.join(", ")}
      WHERE id = $${idx}
      RETURNING id, title, description, category, priority, requester, sector, status,
                created_at AS "createdAt", created_by AS "createdBy",
                updated_at AS "updatedAt", updated_by AS "updatedBy",
                completed_at AS "completedAt", completed_by AS "completedBy",
                resolution_text AS "resolutionText", resolution_image AS "resolutionImage",
                attachment_url AS "attachmentUrl", attachment_type AS "attachmentType",
                requester_ip AS "requesterIp", status_note AS "statusNote"`,
    params
  );
  const t = updatedRows[0];

  await query(
    `INSERT INTO task_history (task_id, at, by_username, action, text)
     VALUES ($1, $2, $3, $4, $5)`,
    [t.id, updatedAt, username, "edit", `Editou — ${historyParts.join("; ")}.`]
  );

  t.done = t.status === "done";
  const [withHist] = await attachHistoryToTasks([t]);
  return withHist;
}

async function dbUpdateTaskDone({ id, username, body }) {
  const { rows } = await query(
    `SELECT id, title, description, category, priority, requester, sector, status,
            requester_phone AS "requesterPhone", csat_rating AS "csatRating", csat_comment AS "csatComment",
            created_at AS "createdAt", created_by AS "createdBy",
            updated_at AS "updatedAt", updated_by AS "updatedBy",
            completed_at AS "completedAt", completed_by AS "completedBy",
            resolution_text AS "resolutionText", resolution_image AS "resolutionImage"
       FROM tasks
      WHERE id = $1 AND status != 'deleted'
      LIMIT 1`,
    [id]
  );
  if (!rows.length) return null;
  const current = rows[0];

  const wasDone = current.status === "done";
  const now = nowISO();
  const newStatus =
    body.done !== undefined
      ? body.done
        ? "done"
        : "open"
      : wasDone
      ? "open"
      : "done";

  const fields = [];
  const params = [];
  let idx = 1;

  fields.push(`status = $${idx++}`);
  params.push(newStatus);
  fields.push(`updated_at = $${idx++}`);
  params.push(now);
  fields.push(`updated_by = $${idx++}`);
  params.push(username);

  let completedAt = current.completedAt;
  let completedBy = current.completedBy;
  if (!wasDone && newStatus === "done") {
    completedAt = now;
    completedBy = username;
  } else if (wasDone && newStatus === "open") {
    completedAt = null;
    completedBy = null;
  }

  fields.push(`completed_at = $${idx++}`);
  params.push(completedAt);
  fields.push(`completed_by = $${idx++}`);
  params.push(completedBy);

  if (body.resolutionText !== undefined) {
    fields.push(`resolution_text = $${idx++}`);
    params.push(body.resolutionText || null);
  } else if (wasDone && newStatus === "open") {
    fields.push(`resolution_text = $${idx++}`);
    params.push(null);
  }

  if (body.resolutionImage !== undefined) {
    let resolvedImgUrl = body.resolutionImage || null;
    if (resolvedImgUrl && String(resolvedImgUrl).startsWith("data:image/")) {
      const saved = saveAttachmentToDisk(resolvedImgUrl);
      resolvedImgUrl = saved.url;
    }
    fields.push(`resolution_image = $${idx++}`);
    params.push(resolvedImgUrl);
  } else if (wasDone && newStatus === "open") {
    fields.push(`resolution_image = $${idx++}`);
    params.push(null);
  }

  params.push(id);
  const { rows: updatedRows } = await query(
    `UPDATE tasks
        SET ${fields.join(", ")}
      WHERE id = $${idx}
      RETURNING id, title, description, category, priority, requester, sector, status,
                requester_phone AS "requesterPhone", csat_rating AS "csatRating", csat_comment AS "csatComment",
                created_at AS "createdAt", created_by AS "createdBy",
                updated_at AS "updatedAt", updated_by AS "updatedBy",
                completed_at AS "completedAt", completed_by AS "completedBy",
                resolution_text AS "resolutionText", resolution_image AS "resolutionImage",
                attachment_url AS "attachmentUrl", attachment_type AS "attachmentType",
                requester_ip AS "requesterIp", status_note AS "statusNote"`,
    params
  );
  const t = updatedRows[0];

  let action = null;
  let text = null;
  if (!wasDone && newStatus === "done") {
    action = "complete";
    const resSnippet = t.resolutionText
      ? " — " + String(t.resolutionText).trim().slice(0, 120)
      : ".";
    text = `Concluiu o chamado${resSnippet}`;
    notifyRequesterCompletion(t, t.resolutionText, username).catch(err =>
      log(`[WARN] Notificação WhatsApp solicitante (#${t.id}): ${err.message}`)
    );
  } else if (wasDone && newStatus === "open") {
    action = "reopen";
    text = "Reabriu o chamado.";
  }

  if (action) {
    await query(
      `INSERT INTO task_history (task_id, at, by_username, action, text)
       VALUES ($1, $2, $3, $4, $5)`,
      [t.id, now, username, action, text]
    );
  }

  t.done = t.status === "done";
  const [withHist] = await attachHistoryToTasks([t]);
  return withHist;
}

async function dbDeleteTask({ id, username, reason }) {
  const { rows } = await query(
    `SELECT id FROM tasks WHERE id = $1 AND status != 'deleted' LIMIT 1`,
    [id]
  );
  if (!rows.length) return null;
  const now = nowISO();

  const { rows: updatedRows } = await query(
    `UPDATE tasks
        SET status = 'deleted',
            deleted_at = $2,
            deleted_by = $3,
            deleted_reason = $4
      WHERE id = $1
      RETURNING id, title, description, category, priority, requester, sector, status,
                created_at AS "createdAt", created_by AS "createdBy",
                updated_at AS "updatedAt", updated_by AS "updatedBy",
                completed_at AS "completedAt", completed_by AS "completedBy",
                resolution_text AS "resolutionText", resolution_image AS "resolutionImage",
                deleted_at AS "deletedAt", deleted_by AS "deletedBy", deleted_reason AS "deletedReason"`,
    [id, now, username, reason]
  );
  const t = updatedRows[0];

  await query(
    `INSERT INTO task_history (task_id, at, by_username, action, text)
     VALUES ($1, $2, $3, $4, $5)`,
    [t.id, now, username, "delete", `Excluiu — motivo: "${reason}"`]
  );

  t.done = t.status === "done";
  const [withHist] = await attachHistoryToTasks([t]);
  return withHist;
}

async function dbRestoreTask({ id, username }) {
  const { rows } = await query(
    `SELECT id, completed_at AS "completedAt", deleted_reason AS "deletedReason"
       FROM tasks
      WHERE id = $1 AND status = 'deleted'
      LIMIT 1`,
    [id]
  );
  if (!rows.length) return null;
  const current = rows[0];
  const now = nowISO();
  const restoredStatus = current.completedAt ? "done" : "open";

  const { rows: updatedRows } = await query(
    `UPDATE tasks
        SET status = $2,
            deleted_at = NULL,
            deleted_by = NULL,
            deleted_reason = NULL,
            updated_at = $3,
            updated_by = $4
      WHERE id = $1
      RETURNING id, title, description, category, priority, requester, sector, status,
                created_at AS "createdAt", created_by AS "createdBy",
                updated_at AS "updatedAt", updated_by AS "updatedBy",
                completed_at AS "completedAt", completed_by AS "completedBy",
                resolution_text AS "resolutionText", resolution_image AS "resolutionImage",
                attachment_url AS "attachmentUrl", attachment_type AS "attachmentType",
                requester_ip AS "requesterIp", status_note AS "statusNote"`,
    [id, restoredStatus, now, username]
  );
  const t = updatedRows[0];

  await query(
    `INSERT INTO task_history (task_id, at, by_username, action, text)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      t.id,
      now,
      username,
      "restore",
      `Restaurou o chamado (estava excluído por: "${current.deletedReason || "-"}").`,
    ]
  );

  t.done = t.status === "done";
  const [withHist] = await attachHistoryToTasks([t]);
  return withHist;
}

// DB - FECHAMENTOS (day_closures)
async function dbCloseDay(username) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: pendingTasks } = await client.query(
      `SELECT id, title
         FROM tasks
        WHERE status = 'done'
          AND closure_id IS NULL
        FOR UPDATE`
    );

    if (!pendingTasks.length) {
      await client.query("ROLLBACK");
      return { error: "Não há chamados concluídos pendentes de fechamento." };
    }

    const closureDate = localDateISO();
    const closedAt = nowISO();
    const taskCount = pendingTasks.length;

    const { rows: closureRows } = await client.query(
      `INSERT INTO day_closures (closure_date, closed_at, closed_by, task_count)
       VALUES ($1, $2, $3, $4)
       RETURNING id,
                 closure_date::text AS "closureDate",
                 closed_at          AS "closedAt",
                 closed_by          AS "closedBy",
                 task_count         AS "taskCount"`,
      [closureDate, closedAt, username, taskCount]
    );
    const closure = closureRows[0];
    const taskIds = pendingTasks.map(t => t.id);

    await client.query(
      `UPDATE tasks
          SET closure_id         = $1,
              closed_in_batch_at = $2,
              export_ready       = TRUE
        WHERE id = ANY($3::bigint[])`,
      [closure.id, closedAt, taskIds]
    );

    const histText = `Incluído no fechamento #${closure.id} (${closureDate}) por ${username}.`;
    await client.query(
      `INSERT INTO task_history (task_id, at, by_username, action, text)
       SELECT UNNEST($1::bigint[]), $2, $3, 'closure', $4`,
      [taskIds, closedAt, username, histText]
    );

    await client.query("COMMIT");
    log(`📦 Fechamento #${closure.id} por ${username} — ${taskCount} chamado(s)`);
    return { closure, taskIds, taskCount };
  } catch (err) {
    await client.query("ROLLBACK");
    log(`[WARN] Erro no fechamento: ${err.message}`);
    throw err;
  } finally {
    client.release();
  }
}

async function dbListClosures() {
  const { rows } = await query(
    `SELECT id,
            closure_date::text AS "closureDate",
            closed_at          AS "closedAt",
            closed_by          AS "closedBy",
            task_count         AS "taskCount"
       FROM day_closures
      ORDER BY closed_at DESC, id DESC`
  );
  return rows;
}

async function dbGetClosureTasks(closureId) {
  const { rows } = await query(
    `SELECT
       t.id,
       t.title,
       t.description,
       t.category,
       t.priority,
       t.requester,
       t.sector,
       t.created_at          AS "createdAt",
       t.created_by          AS "createdBy",
       t.completed_at        AS "completedAt",
       t.completed_by        AS "completedBy",
       t.resolution_text     AS "resolutionText",
       t.resolution_image    AS "resolutionImage",
       t.closure_id          AS "closureId",
       t.closed_in_batch_at  AS "closedInBatchAt",
       dc.closure_date::text AS "closureDate",
       dc.closed_by          AS "closedBy"
     FROM tasks t
     JOIN day_closures dc ON dc.id = t.closure_id
     WHERE t.closure_id = $1
     ORDER BY t.completed_at ASC NULLS LAST, t.id ASC`,
    [closureId]
  );
  return attachHistoryToTasks(rows);
}

async function dbExportClosureJson(closureId) {
  const { rows: closureRows } = await query(
    `SELECT id,
            closure_date::text AS "closureDate",
            closed_at          AS "closedAt",
            closed_by          AS "closedBy",
            task_count         AS "taskCount"
       FROM day_closures
      WHERE id = $1
      LIMIT 1`,
    [closureId]
  );
  if (!closureRows.length) return null;
  const closure = closureRows[0];

  const tasks = await dbGetClosureTasks(closureId);

  return {
    export_meta: {
      system: "TI.CSL",
      exported_at: nowISO(),
      closure_id: closure.id,
      closure_date: closure.closureDate,
      closed_at: closure.closedAt,
      closed_by: closure.closedBy,
      task_count: closure.taskCount,
    },
    tasks: tasks.map(t => ({
      id: t.id,
      title: t.title,
      description: t.description,
      category: t.category,
      priority: t.priority,
      requester: t.requester || null,
      sector: t.sector || null,
      created_at: t.createdAt,
      created_by: t.createdBy,
      completed_at: t.completedAt,
      completed_by: t.completedBy,
      resolution_text: t.resolutionText,
      has_image: !!t.resolutionImage,
      closure_id: t.closureId,
      closure_date: t.closureDate,
      closed_at: t.closedInBatchAt,
      closed_by: t.closedBy,
      history: t.history || [],
    })),
  };
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderBatchLabelsHtml({ equipments, distinctSectors, selectedSector }) {
  const cardsHtml = equipments
    .map(
      eq => `
    <div class="label-card">
      <div class="label-header">
        <img src="/logo-csl.png" class="label-logo" alt="CSL" />
        <div class="label-header-text">
          <div class="label-title">CASA SÃO LUIZ</div>
          <div class="label-sub">SUPORTE DE TI · AUTOATENDIMENTO</div>
        </div>
      </div>
      <div class="label-body">
        <div class="label-qr-wrap">
          <img src="${eq.qrDataUrl}" class="label-qr" alt="QR Code ${escHtml(eq.name)}" />
        </div>
        <div class="label-info">
          <div class="label-name">${escHtml(eq.name)}</div>
          <div class="label-sector">Setor: <strong>${escHtml(eq.sector || "Geral")}</strong></div>
          <div class="label-type">Tipo: ${escHtml(eq.type || "Computador")}</div>
          <div class="label-tech-box">
            <span>IP: <code>${escHtml(eq.ip || "—")}</code></span>
            ${eq.anydesk ? `<span>AnyDesk: <code>${escHtml(eq.anydesk)}</code></span>` : ""}
          </div>
        </div>
      </div>
      <div class="label-footer">
        📲 Aponte a câmera para abrir chamado deste computador
      </div>
    </div>
  `
    )
    .join("");

  const sectorOptions = [
    '<option value="all" ' +
      (selectedSector === "all" ? "selected" : "") +
      '>Todos os Setores (' +
      equipments.length +
      ' equipamentos)</option>',
  ]
    .concat(
      distinctSectors.map(
        s => `<option value="${escHtml(s)}" ${selectedSector === s ? "selected" : ""}>${escHtml(s)}</option>`
      )
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Folha A4 — Etiquetas QR Code de Equipamentos — TI.CSL</title>
  <link rel="icon" type="image/png" href="/logo-csl.png" />
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #0b1928;
      color: #334155;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    .toolbar {
      position: sticky;
      top: 0;
      z-index: 100;
      background: #0f243a;
      border-bottom: 1.5px solid rgba(212,168,75,.35);
      padding: .85rem 1.5rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 1rem;
      box-shadow: 0 4px 15px rgba(0,0,0,.4);
    }
    .toolbar-brand { display: flex; align-items: center; gap: .7rem; }
    .toolbar-brand img { height: 32px; }
    .toolbar-brand strong { color: #fff; font-size: .95rem; }
    .toolbar-brand span { color: #94a3b8; font-size: .78rem; display: block; }
    .toolbar-controls { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
    .select-ctrl {
      background: #081422;
      border: 1px solid #334155;
      color: #fff;
      padding: .45rem .8rem;
      border-radius: 6px;
      font-size: .82rem;
    }
    .btn-print {
      background: #d4a84b;
      color: #0b1928;
      font-weight: 700;
      border: none;
      padding: .5rem 1.3rem;
      border-radius: 6px;
      cursor: pointer;
      font-size: .85rem;
      display: inline-flex;
      align-items: center;
      gap: .4rem;
      transition: background .15s;
    }
    .btn-print:hover { background: #e0b85c; }
    .btn-close {
      background: transparent;
      border: 1px solid #475569;
      color: #cbd5e1;
      padding: .45rem .85rem;
      border-radius: 6px;
      font-size: .82rem;
      cursor: pointer;
    }
    .btn-close:hover { color: #fff; border-color: #94a3b8; }

    .sheet-wrapper {
      max-width: 210mm;
      margin: 1.5rem auto;
      background: #ffffff;
      padding: 8mm 6mm;
      box-shadow: 0 8px 30px rgba(0,0,0,.5);
      min-height: 297mm;
    }

    .labels-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 5mm;
    }

    .labels-grid.layout-2col {
      grid-template-columns: repeat(2, 1fr);
      gap: 7mm;
    }

    .label-card {
      border: 1.5px dashed #0b1928;
      border-radius: 8px;
      padding: 6px 8px;
      background: #ffffff;
      color: #0b1928;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      height: 45mm;
      box-sizing: border-box;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    .labels-grid.layout-2col .label-card {
      height: 56mm;
      padding: 8px 12px;
    }

    .label-header {
      display: flex;
      align-items: center;
      gap: 5px;
      border-bottom: 1px solid #0b1928;
      padding-bottom: 3px;
    }
    .label-logo { height: 18px; filter: grayscale(100%); }
    .label-header-text { line-height: 1.1; }
    .label-title { font-size: 7.5pt; font-weight: 800; letter-spacing: .02em; color: #0b1928; }
    .label-sub { font-size: 5pt; font-weight: 600; color: #475569; }

    .label-body {
      display: flex;
      align-items: center;
      gap: 6px;
      margin: 3px 0;
      flex: 1;
    }
    .label-qr-wrap { flex-shrink: 0; }
    .label-qr {
      width: 24mm;
      height: 24mm;
      display: block;
      border: 1px solid #cbd5e1;
      border-radius: 4px;
      padding: 2px;
      background: #fff;
    }
    .labels-grid.layout-2col .label-qr {
      width: 32mm;
      height: 32mm;
    }

    .label-info { flex: 1; min-width: 0; }
    .label-name { font-size: 8.5pt; font-weight: 800; color: #0b1928; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.2; }
    .label-sector { font-size: 6.5pt; color: #334155; margin-top: 2px; }
    .label-type { font-size: 6pt; color: #64748b; }
    .label-tech-box {
      margin-top: 3px;
      background: #f1f5f9;
      border-radius: 3px;
      padding: 2px 4px;
      font-size: 5.5pt;
      font-family: monospace;
      color: #0b1928;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }

    .label-footer {
      font-size: 5.5pt;
      font-weight: 600;
      color: #475569;
      text-align: center;
      border-top: 1px dashed #cbd5e1;
      padding-top: 2px;
      line-height: 1.1;
    }

    @media print {
      @page {
        size: A4 portrait;
        margin: 6mm 5mm;
      }
      body { background: #fff !important; }
      .no-print { display: none !important; }
      .sheet-wrapper {
        margin: 0 !important;
        padding: 0 !important;
        box-shadow: none !important;
        max-width: 100% !important;
        min-height: auto !important;
      }
      .labels-grid {
        gap: 4mm !important;
      }
      .label-card {
        border-color: #000 !important;
        box-shadow: none !important;
      }
    }
  </style>
</head>
<body>

  <div class="toolbar no-print">
    <div class="toolbar-brand">
      <img src="/logo-csl.png" alt="CSL" />
      <div>
        <strong>Impressão de Etiquetas QR Code em Lote</strong>
        <span>Folha A4 para papel adesivo (Pimaco / Colacril)</span>
      </div>
    </div>
    <div class="toolbar-controls">
      <label style="color:#cbd5e1;font-size:.8rem;font-weight:600">Setor:</label>
      <select class="select-ctrl" onchange="window.location.href='/equipments/batch-print?sector='+encodeURIComponent(this.value)">
        ${sectorOptions}
      </select>

      <label style="color:#cbd5e1;font-size:.8rem;font-weight:600">Layout:</label>
      <select class="select-ctrl" id="layout-toggle" onchange="setLayout(this.value)">
        <option value="layout-3col">3 colunas (18 etiquetas/folha - Pimaco 6182)</option>
        <option value="layout-2col">2 colunas (10 etiquetas/folha - Pimaco 6180)</option>
      </select>

      <button class="btn-print" onclick="window.print()">
        <span>🖨️ Imprimir Folha A4</span>
      </button>
      <button class="btn-close" onclick="window.close()">✕ Fechar</button>
    </div>
  </div>

  <div class="sheet-wrapper">
    ${
      equipments.length === 0
        ? `
      <div style="text-align:center;padding:4rem 2rem;color:#64748b">
        <div style="font-size:2.5rem;margin-bottom:1rem">🖥️</div>
        <h2 style="color:#0b1928;font-size:1.15rem;margin-bottom:.5rem">Nenhum equipamento cadastrado para este setor.</h2>
        <p style="font-size:.85rem">Cadastre os equipamentos com nome e IP no painel da TI para gerar as etiquetas.</p>
      </div>
    `
        : `
      <div class="labels-grid" id="labels-container">
        ${cardsHtml}
      </div>
    `
    }
  </div>

  <script>
    function setLayout(mode) {
      const container = document.getElementById("labels-container");
      if (!container) return;
      if (mode === "layout-2col") {
        container.classList.add("layout-2col");
      } else {
        container.classList.remove("layout-2col");
      }
    }
  </script>
</body>
</html>`;
}

// SERVIDOR HTTP
const server = http.createServer(async (req, res) => {
  try {
    res._reqAcceptEncoding = req.headers["accept-encoding"] || "";
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const parsedUrl = url;
    const pathname = url.pathname;
    const method = req.method;
    res._isBiRoute = pathname.startsWith("/bi/");

    // OPTIONS (preflight CORS - restrito exclusivamente às rotas de BI / Power BI)
    if (method === "OPTIONS") {
      if (res._isBiRoute) {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-BI-Key",
          ...SECURITY_HEADERS,
        });
      } else {
        res.writeHead(204, { ...SECURITY_HEADERS });
      }
      return res.end();
    }

    // Camada 1: Mini-WAF Interno, Honeypot Traps & Quarentena Automática de IP
    if (!checkWafRequest(req, res, pathname)) return;

    // Camada 2: Proteção Anti-CSRF (Validação estrita de Origin / Referer em mutações)
    if (!checkCsrfOrigin(req, res, pathname, method)) return;

    const session = await getSession(req);
    log(`> ${method} ${pathname} [${session ? session.username + "/" + session.role : "anon"}]`);

    // LOGIN
    if (pathname === "/login" && method === "POST") {
      try {
        const body = await parseBody(req);
        const rawUsername = body.username;
        const password = body.password;
        if (!rawUsername || !password) {
          return json(res, 400, { error: "Usuário e senha são obrigatórios." });
        }

        const username = normalizeUsername(rawUsername);
        const clientIp = getEffectiveAttackerIp(req);
        const limit = checkLoginLimit(username.toLowerCase(), clientIp);
        if (!limit.allowed) {
          logAudit(req, {
            category: "AUTH",
            action: "LOGIN_BLOCKED",
            username,
            targetIp: clientIp,
            details: limit.message,
            status: "FAILURE"
          });
          return json(res, 429, { error: limit.message });
        }

        const { user } = await lookupUser(username);
        if (!user || !verifyPassword(password, user.passwordHash)) {
          recordFailedLogin(username.toLowerCase(), clientIp);
          logAudit(req, {
            category: "AUTH",
            action: "LOGIN_FAILED",
            username,
            targetIp: clientIp,
            details: "Tentativa de login com credenciais inválidas",
            status: "FAILURE"
          });
          return json(res, 401, { error: "Usuário ou senha inválidos." });
        }

        clearLoginAttempts(username.toLowerCase(), clientIp);
        const token = await createSession(user);
        const cookie = buildSessionCookie(token, req);
        log(`[OK] Login: ${user.username} (${user.role})`);
        logAudit(req, {
          category: "AUTH",
          action: "LOGIN",
          userId: user.id,
          username: user.username,
          details: `Login autorizado com perfil ${user.role}`,
          status: "SUCCESS"
        });
        return json(
          res,
          200,
          { ok: true, username: user.username, role: user.role },
          { "Set-Cookie": cookie }
        );
      } catch (e) {
        log(`[WARN] /login erro: ${e.message}`);
        return json(res, 400, { error: e.message });
      }
    }

    // LOGOUT
    if (pathname === "/logout" && (method === "GET" || method === "POST")) {
      if (session) {
        log(`🚪 Logout: ${session.username}`);
        logAudit(session, {
          category: "AUTH",
          action: "LOGOUT",
          userId: session.user_id,
          username: session.username,
          details: "Sessão encerrada voluntariamente",
          status: "SUCCESS"
        });
        await destroySession(session.token);
      }
      const expired = `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`;
      if (method === "POST") {
        return json(res, 200, { ok: true }, { "Set-Cookie": expired, ...NO_CACHE_HEADERS });
      }
      return redirect(res, "/login.html", { "Set-Cookie": expired });
    }

    // /me
    if (pathname === "/me" && method === "GET") {
      if (!session) return json(res, 401, { error: "Sessão expirada. Faça login novamente." });
      return json(res, 200, { username: session.username, role: session.role });
    }

    // PUT /me/password - Alteração de Senha pelo próprio Usuário (Tech / Admin)
    if (pathname === "/me/password" && method === "PUT") {
      if (!requireAuth(session, res)) return;
      try {
        const body = await parseBody(req);
        const currentPassword = String(body.currentPassword || "");
        const newPassword = String(body.newPassword || "");

        if (!currentPassword || !newPassword) {
          return json(res, 400, { error: "Informe a senha atual e a nova senha." });
        }
        if (newPassword.length < 4) {
          return json(res, 400, { error: "A nova senha deve ter no mínimo 4 caracteres." });
        }

        const { user } = await lookupUser(session.username);
        if (!user || !verifyPassword(currentPassword, user.passwordHash)) {
          await logAudit({ session, headers: req.headers, socket: req.socket }, {
            category: "AUTH",
            action: "PASSWORD_CHANGE_SELF",
            details: "Tentativa de alteração de senha própria falhou: senha atual incorreta",
            status: "FAILURE",
          });
          return json(res, 401, { error: "A senha atual informada está incorreta." });
        }

        const newHash = hashPassword(newPassword);
        await query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [newHash, user.id]);

        await logAudit({ session, headers: req.headers, socket: req.socket }, {
          category: "AUTH",
          action: "PASSWORD_CHANGE_SELF",
          details: "Usuário alterou a própria senha com sucesso",
          status: "SUCCESS",
        });

        log(`[AUTH] Usuário ${session.username} (${session.role}) alterou a própria senha.`);
        return json(res, 200, { ok: true, message: "Sua senha foi alterada com sucesso!" });
      } catch (err) {
        log(`[WARN] PUT /me/password erro: ${err.message}`);
        return json(res, 500, { error: "Erro ao alterar senha: " + err.message });
      }
    }

    // /events - Canal SSE de Tempo Real
    if (pathname === "/events" && method === "GET") {
      if (!requireAuth(session, res)) return;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        ...SECURITY_HEADERS,
      });
      res.write(`data: ${JSON.stringify({ type: "connected", at: Date.now() })}\n\n`);
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    // /admin/health - Diagnóstico de Infraestrutura (Admin)
    if (pathname === "/admin/health" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const dbStart = Date.now();
        const [sizeRes, countsRes] = await Promise.all([
          query(`SELECT pg_database_size(current_database()) AS db_bytes`),
          query(`
            SELECT
              (SELECT COUNT(*)::int FROM tasks WHERE status != 'deleted') AS tasks_active,
              (SELECT COUNT(*)::int FROM tasks WHERE status = 'deleted') AS tasks_deleted,
              (SELECT COUNT(*)::int FROM day_closures) AS closures_total,
              (SELECT COUNT(*)::int FROM equipments) AS equipments_total,
              (SELECT COUNT(*)::int FROM users) AS users_total,
              (SELECT COUNT(*)::int FROM sessions WHERE expires_at > NOW()) AS active_sessions,
              (SELECT COUNT(*)::int FROM audit_logs) AS audit_logs_total
          `),
        ]);
        const dbLatencyMs = Math.max(1, Date.now() - dbStart);
        const dbBytes = parseInt(sizeRes.rows[0]?.db_bytes || 0, 10);
        const c = countsRes.rows[0] || {};
        const mem = process.memoryUsage();
        const uploadsStats = getFolderStats(UPLOADS_DIR);
        const backupsStats = getFolderStats(BACKUPS_DIR);
        const dbSizeMb = (dbBytes / (1024 * 1024)).toFixed(1) + " MB";

        return json(res, 200, {
          status: "online",
          checkedAt: nowISO(),
          dbOk: true,
          dbLatencyMs,
          dbSize: dbSizeMb,
          uptimeSec: Math.floor(process.uptime()),
          nodeMemoryMb: Math.round(mem.rss / (1024 * 1024)),
          nodeVersion: process.version,
          sseClients: sseClients.size,
          uploadsCount: uploadsStats.files,
          uploadsSizeMb: (uploadsStats.bytes / (1024 * 1024)).toFixed(2),
          lastMaintenance: lastDbMaintenanceInfo,
          counts: {
            tasks: (c.tasks_active || 0) + (c.tasks_deleted || 0),
            tasksActive: c.tasks_active || 0,
            tasksDeleted: c.tasks_deleted || 0,
            closures: c.closures_total || 0,
            equipments: c.equipments_total || 0,
            users: c.users_total || 0,
            activeSessions: c.active_sessions || 0,
            auditLogs: c.audit_logs_total || 0,
          },
          backups: backupsStats.list.slice(0, 15).map(b => ({
            name: b.name,
            sizeBytes: b.sizeBytes,
            sizeKb: (b.sizeBytes / 1024).toFixed(1),
            createdAt: b.updatedAt,
          })),
          db: {
            latencyMs: dbLatencyMs,
            sizeBytes: dbBytes,
            tasksActive: c.tasks_active || 0,
            tasksDeleted: c.tasks_deleted || 0,
            closuresTotal: c.closures_total || 0,
            equipmentsTotal: c.equipments_total || 0,
            activeSessions: c.active_sessions || 0,
          },
          server: {
            hostname: os.hostname(),
            platform: `${os.type()} ${os.release()}`,
            nodeVersion: process.version,
            processUptimeSec: Math.floor(process.uptime()),
            osUptimeSec: Math.floor(os.uptime()),
            nodeRssBytes: mem.rss,
            osTotalMemBytes: os.totalmem(),
            osFreeMemBytes: os.freemem(),
            sseClients: sseClients.size,
          },
          storage: {
            uploadsFiles: uploadsStats.files,
            uploadsBytes: uploadsStats.bytes,
            backupsFiles: backupsStats.files,
            backupsBytes: backupsStats.bytes,
            backupsList: backupsStats.list.slice(0, 15),
            disk: getDiskUsage(),
            health: getStorageHealth(),
          },
        });
      } catch (e) {
        log(`[WARN] GET /admin/health erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao consultar saúde do servidor." });
      }
    }

    // /system/storage-health - Diagnóstico em Tempo Real de Disco e Backups (Admin / Tech)
    if (pathname === "/system/storage-health" && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      return json(res, 200, getStorageHealth());
    }

    // /admin/backup - Download completo & Geração de Snapshot
    if (pathname === "/admin/backup" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const payload = await buildFullBackupPayload();
        const fileName = `backup_ti_csl_${localDateISO()}.json`;
        const rawBuf = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
        log(`[DB] Admin ${session.username} baixou backup completo (${(rawBuf.length / 1024).toFixed(1)} KB)`);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${fileName}"`,
          ...SECURITY_HEADERS,
        });
        return res.end(rawBuf);
      } catch (e) {
        log(`[WARN] GET /admin/backup erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao gerar backup para download." });
      }
    }

    if (pathname === "/admin/backup/now" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      const resBackup = await saveAutoBackupToDisk(true);
      if (!resBackup.ok) return json(res, 500, { error: resBackup.error || "Falha ao salvar backup." });
      return json(res, 200, {
        ok: true,
        fileName: resBackup.fileName,
        filename: resBackup.fileName,
        sizeBytes: resBackup.sizeBytes,
        message: `Backup salvo no servidor: ${resBackup.fileName}`,
      });
    }

    if (pathname === "/admin/db-maintenance" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      const maintRes = await runDatabaseMaintenance(session.username || "admin");
      if (!maintRes.ok) {
        return json(res, 500, { error: maintRes.error || "Falha ao executar manutenção do banco." });
      }
      return json(res, 200, maintRes);
    }

    if ((pathname === "/admin/whatsapp-status" || pathname === "/admin/telegram-status") && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      const cfg = getWhatsAppConfig();
      return json(res, 200, cfg);
    }

    if (pathname === "/admin/whatsapp/connect" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const state = await getEvolutionState();
        registerEvolutionWebhook(`http://127.0.0.1:${PORT}/public/evolution-webhook`).catch(() => {});
        return json(res, 200, state);
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (pathname === "/admin/whatsapp/groups" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const data = await fetchEvolutionGroups();
        return json(res, 200, { ok: true, ...data, currentConfig: getWhatsAppConfig() });
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (pathname === "/admin/whatsapp/config" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const body = await parseBody(req);
        const recipient = String(body.recipient || "").trim();
        const url = body.url ? String(body.url).trim() : undefined;
        const apiKey = body.apiKey ? String(body.apiKey).trim() : undefined;
        const instance = body.instance ? String(body.instance).trim() : undefined;

        const updated = saveWhatsAppConfigToEnv({ url, apiKey, instance, recipient });
        log(`[INFO] Configuração do WhatsApp salva pelo Admin ${session.username}: Destinatário=${recipient || "(vazio)"}`);
        await logAudit(session, {
          category: "ADMIN",
          action: "WHATSAPP_CONFIG_UPDATE",
          details: { recipient, instance: updated.instance, url: updated.url },
          status: "SUCCESS",
        });
        return json(res, 200, { ok: true, config: updated });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (pathname === "/admin/test-alert" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const body = await parseBody(req).catch(() => ({}));
        if (body && body.recipient && String(body.recipient).trim()) {
          saveWhatsAppConfigToEnv({ recipient: String(body.recipient).trim() });
        }
        const result = await sendTestAlert(session.username);
        if (result.ok) {
          return json(res, 200, { ok: true, message: "Mensagem de teste enviada com sucesso ao WhatsApp!", config: getWhatsAppConfig() });
        } else {
          return json(res, 400, {
            ok: false,
            error: result.reason === "disabled"
              ? "Informe o número ou selecione o Grupo da TI no campo 'Destinatário do WhatsApp' logo abaixo e clique em Salvar."
              : (result.error || "Erro ao enviar para o WhatsApp.")
          });
        }
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    // /admin/reset-system - Limpa chamados, históricos e uploads (Admin)
    if (pathname === "/admin/reset-system" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const body = await parseBody(req);
        if (body.confirm !== "ZERAR") {
          return json(res, 400, { error: 'Confirmação inválida. Envie {"confirm": "ZERAR"}.' });
        }

        // Snapshot de segurança antes de zerar
        try { await saveAutoBackupToDisk(true); } catch (_) {}

        // Trunca chamados, histórico e fechamentos reiniciando ID em 1
        await query("TRUNCATE TABLE task_history, tasks, day_closures RESTART IDENTITY CASCADE");

        // Limpa fotos e anexos em public/uploads
        const uploadsDir = path.join(PUBLIC_DIR, "uploads");
        if (fs.existsSync(uploadsDir)) {
          for (const f of fs.readdirSync(uploadsDir)) {
            if (f === ".gitkeep") continue;
            try { fs.unlinkSync(path.join(uploadsDir, f)); } catch (_) {}
          }
        }

        log(`[ADMIN RESET] Sistema zerado por ${session.username} (${session.role}).`);
        broadcastTaskUpdate("tasks_cleared", { message: "Sistema zerado pelo administrador." });

        return json(res, 200, {
          ok: true,
          message: "Todos os chamados, históricos e anexos de teste foram apagados com sucesso! O próximo chamado será o #1."
        });
      } catch (e) {
        log(`[WARN] POST /admin/reset-system erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao zerar sistema: " + e.message });
      }
    }

    // /admin/audit-logs - Trilha de Auditoria Imutável (Somente Admin)
    if (pathname === "/admin/audit-logs" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const queryParams = parsedUrl.searchParams;
        const limit = Math.max(1, Math.min(200, parseInt(queryParams.get("limit") || 50, 10)));
        const offset = Math.max(0, parseInt(queryParams.get("offset") || 0, 10));
        const category = (queryParams.get("category") || "").trim();
        const status = (queryParams.get("status") || "").trim();
        const q = (queryParams.get("q") || "").trim();

        const params = [];
        const wheres = [];

        if (category && category !== "ALL") {
          params.push(category);
          wheres.push(`category = $${params.length}`);
        }
        if (status && status !== "ALL") {
          params.push(status);
          wheres.push(`status = $${params.length}`);
        }
        if (q) {
          params.push(`%${q.toLowerCase()}%`);
          wheres.push(`(LOWER(username) LIKE $${params.length} OR LOWER(action) LIKE $${params.length} OR LOWER(details) LIKE $${params.length} OR target_ip LIKE $${params.length} OR target_id LIKE $${params.length})`);
        }

        const whereSql = wheres.length ? `WHERE ${wheres.join(" AND ")}` : "";

        const countRes = await query(`SELECT COUNT(*) AS total FROM audit_logs ${whereSql}`, params);
        const total = parseInt(countRes.rows[0]?.total || 0, 10);

        params.push(limit);
        const limitIdx = params.length;
        params.push(offset);
        const offsetIdx = params.length;

        const { rows } = await query(
          `SELECT id, created_at AS "createdAt", user_id AS "userId", username, client_ip AS "clientIp",
                  category, action, target_id AS "targetId", target_ip AS "targetIp", details, status
             FROM audit_logs
             ${whereSql}
            ORDER BY id DESC
            LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          params
        );

        return json(res, 200, { ok: true, total, logs: rows });
      } catch (err) {
        log(`[WARN] GET /admin/audit-logs erro: ${err.message}`);
        return json(res, 500, { error: "Erro ao buscar trilha de auditoria: " + err.message });
      }
    }

    // /admin/audit-logs/export - Exportação da Trilha em CSV (Somente Admin)
    if (pathname === "/admin/audit-logs/export" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const { rows } = await query(
          `SELECT id, created_at AS "createdAt", username, client_ip AS "clientIp",
                  category, action, target_id AS "targetId", target_ip AS "targetIp", status, details
             FROM audit_logs
            ORDER BY id DESC
            LIMIT 5000`
        );

        let csv = "\uFEFFID;Data e Hora;Usuario;IP Origem;Categoria;Acao;Alvo ID;Alvo IP;Status;Detalhes\r\n";
        for (const r of rows) {
          const dateStr = new Date(r.createdAt).toLocaleString("pt-BR", { timeZone: "America/Bahia" });
          const userStr = (r.username || "").replace(/;/g, " ");
          const ipStr = (r.clientIp || "").replace(/;/g, " ");
          const catStr = (r.category || "").replace(/;/g, " ");
          const actStr = (r.action || "").replace(/;/g, " ");
          const tIdStr = (r.targetId || "").replace(/;/g, " ");
          const tIpStr = (r.targetIp || "").replace(/;/g, " ");
          const stStr = (r.status || "").replace(/;/g, " ");
          const detStr = (r.details || "").replace(/[\r\n;]/g, " ").replace(/"/g, '""');
          csv += `${r.id};${dateStr};${userStr};${ipStr};${catStr};${actStr};${tIdStr};${tIpStr};${stStr};"${detStr}"\r\n`;
        }

        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="trilha_auditoria_csl_${nowISO().slice(0, 10)}.csv"`,
          ...SECURITY_HEADERS,
        });
        return res.end(csv);
      } catch (err) {
        log(`[WARN] GET /admin/audit-logs/export erro: ${err.message}`);
        return json(res, 500, { error: err.message });
      }
    }

    // /meta
    if (pathname === "/meta" && method === "GET") {
      return json(res, 200, {
        categories: CATEGORIES,
        priorities: PRIORITIES,
        sectors: SECTORS,
        equipmentTypes: EQUIPMENT_TYPES,
        announcement: ANNOUNCEMENT,
      });
    }

    // /meta/announcement - Atualiza Comunicado Geral no Portal (Admin / Tech)
    if (pathname === "/meta/announcement" && method === "PUT") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const body = await parseBody(req);
        const active = Boolean(body.active);
        const title = String(body.title || "").trim();
        const message = String(body.message || "").trim();
        const type = ["info", "warning", "danger"].includes(body.type) ? body.type : "warning";
        const targetSector = String(body.targetSector || "Todos").trim();

        if (active && (!title || !message)) {
          return json(res, 400, { error: "Para ativar o comunicado, informe um título e uma mensagem." });
        }

        ANNOUNCEMENT = {
          active,
          title,
          message,
          type,
          targetSector: targetSector || "Todos",
          updatedAt: new Date().toISOString(),
          updatedBy: session.username || "TI",
        };
        saveMetaToDisk();

        log(`📢 Comunicado geral ${active ? "ativado" : "desativado"} por ${session.username}: "${title}"`);
        broadcastTaskUpdate("announcement_updated", { announcement: ANNOUNCEMENT });

        return json(res, 200, { ok: true, announcement: ANNOUNCEMENT });
      } catch (e) {
        log(`[WARN] PUT /meta/announcement erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao atualizar comunicado: " + e.message });
      }
    }
    if (pathname === "/meta" && method === "PUT") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const body = await parseBody(req);
        const onlyEqTypes =
          Array.isArray(body.equipmentTypes) &&
          !body.categories &&
          !body.priorities &&
          !body.sectors;
        if (!onlyEqTypes && !requireRole(session, res, "admin")) return;

        if (Array.isArray(body.categories)) {
          const clean = body.categories.map(c => String(c || "").trim()).filter(Boolean);
          if (!clean.length) {
            return json(res, 400, { error: "A lista de categorias não pode ficar vazia." });
          }
          CATEGORIES = Array.from(new Set(clean));
        }
        if (Array.isArray(body.priorities)) {
          const clean = body.priorities.map(p => String(p || "").trim()).filter(Boolean);
          if (!clean.length) {
            return json(res, 400, { error: "A lista de prioridades não pode ficar vazia." });
          }
          PRIORITIES = Array.from(new Set(clean));
        }
        if (Array.isArray(body.sectors)) {
          const clean = body.sectors.map(s => String(s || "").trim()).filter(Boolean);
          if (!clean.length) {
            return json(res, 400, { error: "A lista de setores não pode ficar vazia." });
          }
          SECTORS = Array.from(new Set(clean));
        }
        if (Array.isArray(body.equipmentTypes)) {
          const clean = body.equipmentTypes.map(t => String(t || "").trim()).filter(Boolean);
          if (!clean.length) {
            return json(res, 400, { error: "A lista de tipos de equipamento não pode ficar vazia." });
          }
          EQUIPMENT_TYPES = Array.from(new Set(clean));
        }
        saveMetaToDisk();
        log(`⚙️ Meta atualizado por ${session.username}`);
        return json(res, 200, {
          categories: CATEGORIES,
          priorities: PRIORITIES,
          sectors: SECTORS,
          equipmentTypes: EQUIPMENT_TYPES,
        });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    // PORTAL PÚBLICO DE ABERTURA DE CHAMADO (/solicitar & /public/*)
    if (pathname === "/solicitar" || pathname === "/solicitar.html") {
      const file = resolveStatic("solicitar.html");
      if (!file) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("solicitar.html não encontrado");
      }
      return serveStatic(res, file, NO_CACHE_HEADERS, req);
    }

    // POST /public/self-resolved - Registro de chamado evitado via Autodiagnóstico Rápido
    if (pathname === "/public/self-resolved" && method === "POST") {
      try {
        const body = await parseBody(req);
        const cat = String(body.category || "Geral").trim();
        const requester = String(body.requester || "Colaborador").trim();
        const sector = String(body.sector || "Geral").trim();
        const tip = String(body.tip || "Dicas gerais").trim();
        log(` [AUTODIAGNÓSTICO] Problema resolvido pelo próprio usuário (${cat} - ${requester} [${sector}] - "${tip}"). Chamado evitado com sucesso!`);
        return json(res, 200, { ok: true, message: "Parabéns por resolver o problema com o autodiagnóstico!" });
      } catch (e) {
        return json(res, 200, { ok: true });
      }
    }

    if (pathname === "/public/tasks" && method === "POST") {
      try {
        const requesterIp = getClientIp(req);
        if (!checkPublicRateLimit(requesterIp)) {
          log(` Rate limit público atingido pelo IP ${requesterIp}`);
          return json(res, 429, {
            error: "Muitos chamados abertos em sequência. Aguarde alguns minutos antes de enviar outro.",
          });
        }
        const body = await parseBody(req);
        const requester = String(body.requester || "").trim().slice(0, 120);
        const sector = normalizeSector(body.sector || "");
        const title = String(body.title || "").trim().slice(0, 200);
        const description = String(body.description || "").trim();
        const category = normalizeCategory(body.category);
        const priority = "Média";
        const requesterPhone = String(body.requesterPhone || body.requester_phone || "").trim().slice(0, 30);

        if (!requester) return json(res, 400, { error: "Informe seu nome." });
        if (!sector) return json(res, 400, { error: "Selecione seu setor." });
        if (!title) return json(res, 400, { error: "Descreva brevemente o problema." });

        const savedMedia = body.attachment ? saveAttachmentToDisk(body.attachment, req) : { url: null, type: null };

        const task = await dbInsertTask({
          title,
          description,
          category,
          priority,
          requester,
          sector,
          attachmentUrl: savedMedia.url,
          attachmentType: savedMedia.type,
          requesterIp,
          requesterPhone,
          username: `${requester} (${sector})`,
        });
        log(` Chamado público #${task.id} aberto por ${requester} [${sector}] (IP: ${requesterIp || "-"})`);
        broadcastTaskUpdate("task_created", { id: task.id, reason: "public_created" });
        notifyNewTicket(task).catch(err => log(` Alerta Telegram (#${task.id}): ${err.message}`));
        return json(res, 201, { ok: true, id: task.id, task });
      } catch (e) {
        log(` POST /public/tasks erro: ${e.message}`);
        return json(res, 400, { error: e.message || "Erro ao registrar chamado." });
      }
    }

    const pubStatusMatch = pathname.match(/^\/public\/tasks\/(\d+)$/);
    if (pubStatusMatch && method === "GET") {
      const tid = parseInt(pubStatusMatch[1], 10);
      try {
        const { rows } = await query(
          `SELECT id, title, category, priority, requester, sector, status, status_note AS "statusNote",
                  requester_phone AS "requesterPhone", csat_rating AS "csatRating", csat_comment AS "csatComment",
                  created_at AS "createdAt", completed_at AS "completedAt",
                  completed_by AS "completedBy", resolution_text AS "resolutionText"
             FROM tasks
            WHERE id = $1 AND status != 'deleted'
            LIMIT 1`,
          [tid]
        );
        if (!rows.length) return json(res, 404, { error: `Chamado #${tid} não encontrado.` });
        const r = rows[0];
        return json(res, 200, {
          id: r.id,
          title: r.title,
          category: r.category,
          priority: formatPriorityLabel(r.priority),
          requester: r.requester,
          sector: r.sector,
          requesterPhone: r.requesterPhone,
          csatRating: r.csatRating,
          csatComment: r.csatComment,
          done: r.status === "done",
          statusNote: r.statusNote || null,
          createdAt: r.createdAt,
          completedAt: r.completedAt,
          completedBy: r.completedBy,
          resolutionText: r.resolutionText,
        });
      } catch (e) {
        return json(res, 500, { error: "Erro ao consultar chamado." });
      }
    }

    // POST /public/tasks/:id/csat - Avaliação de Satisfação (1 a 5 estrelas)
    const pubCsatMatch = pathname.match(/^\/public\/tasks\/(\d+)\/csat$/);
    if (pubCsatMatch && method === "POST") {
      const tid = parseInt(pubCsatMatch[1], 10);
      try {
        const body = await parseBody(req);
        const rating = parseInt(body.rating, 10);
        const comment = String(body.comment || "").trim().slice(0, 500) || null;

        if (isNaN(rating) || rating < 1 || rating > 5) {
          return json(res, 400, { error: "Nota de avaliação deve ser entre 1 e 5 estrelas." });
        }

        const { rows } = await query(
          `SELECT id, title, requester, sector, status, csat_rating FROM tasks WHERE id = $1 AND status != 'deleted' LIMIT 1`,
          [tid]
        );
        if (!rows.length) return json(res, 404, { error: `Chamado #${tid} não encontrado.` });
        if (rows[0].status !== "done") {
          return json(res, 400, { error: "Apenas chamados concluídos podem ser avaliados." });
        }

        await query(
          `UPDATE tasks SET csat_rating = $1, csat_comment = $2, updated_at = NOW() WHERE id = $3`,
          [rating, comment, tid]
        );

        const histText = `Solicitante avaliou com nota ${rating}/5 estrelas${comment ? `: "${comment}"` : ""}.`;
        await query(
          `INSERT INTO task_history (task_id, at, by_username, action, text)
           VALUES ($1, NOW(), $2, 'csat', $3)`,
          [tid, rows[0].requester || "Solicitante", histText]
        );

        broadcastTaskUpdate("task_updated", { id: tid, csatRating: rating, csatComment: comment });
        log(`[INFO] Avaliação CSAT recebida para o chamado #${tid}: ${rating}/5 estrelas`);

        return json(res, 200, { ok: true, id: tid, rating, comment });
      } catch (e) {
        log(` POST /public/tasks/${tid}/csat erro: ${e.message}`);
        return json(res, 400, { error: e.message || "Erro ao registrar avaliação." });
      }
    }

    // WEBHOOK EVOLUTION API - AÇÕES RÁPIDAS & CSAT VIA WHATSAPP
    if (pathname === "/public/evolution-webhook" && method === "POST") {
      try {
        const body = await parseBody(req);
        const event = (body.event || body.type || "").toLowerCase();
        const data = body.data || body;

        // Se não for mensagem recebida, responde 200 OK
        if (event && !event.includes("messages.upsert") && !event.includes("messages_upsert")) {
          return json(res, 200, { status: "ignored_event", event });
        }

        const msgObj = data.message || {};
        const key = data.key || {};
        if (key.fromMe) {
          return json(res, 200, { status: "ignored_from_me" });
        }

        const remoteJid = key.remoteJid || "";
        const participantJid = key.participant || remoteJid;
        const senderPhone = participantJid.replace(/@.*$/, "").replace(/\D/g, "");
        const replyTarget = remoteJid;

        const text = (
          msgObj.conversation ||
          msgObj.extendedTextMessage?.text ||
          msgObj.imageMessage?.caption ||
          ""
        ).trim();

        if (!text) {
          return json(res, 200, { status: "empty_text" });
        }

        const senderPushName = data.pushName || "Técnico";
        const groupInfo = remoteJid && remoteJid.includes("@g.us") ? ` [Grupo: ${remoteJid}]` : "";
        log(` WhatsApp Webhook recebido de ${senderPhone}${groupInfo} (${senderPushName}): "${text}"`);

        // 1. Comando: ASSUMIR <id>
        const matchAssumir = text.match(/^(?:assumir|pegar)\s+#?(\d+)$/i);
        if (matchAssumir) {
          const taskId = parseInt(matchAssumir[1], 10);
          const { rows } = await query(
            `SELECT id, title, requester, sector, status, requester_phone AS "requesterPhone"
               FROM tasks WHERE id = $1 AND status != 'deleted' LIMIT 1`,
            [taskId]
          );
          if (!rows.length) {
            await sendWhatsAppReply(replyTarget, ` Chamado *#${taskId}* não encontrado no TI.CSL.`);
            return json(res, 200, { status: "task_not_found", taskId });
          }
          const task = rows[0];
          const techName = senderPushName || "Técnico via WhatsApp";
          const histText = `Técnico ${techName} assumiu o atendimento via WhatsApp.`;
          await query(
            `INSERT INTO task_history (task_id, at, by_username, action, text)
             VALUES ($1, NOW(), $2, 'assign', $3)`,
            [taskId, techName, histText]
          );
          await query(
            `UPDATE tasks SET updated_at = NOW(), updated_by = $1 WHERE id = $2`,
            [techName, taskId]
          );
          broadcastTaskUpdate("task_updated", { id: taskId, reason: "whatsapp_claim", assignedTo: techName });

          notifyRequesterAssigned(task, techName).catch(err =>
            log(` Falha ao notificar solicitante via WhatsApp (#${taskId}): ${err.message}`)
          );

          await sendWhatsAppReply(
            replyTarget,
            ` *Chamado #${taskId} assumido com sucesso!*\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            ` *Título:* ${task.title}\n` +
            ` *Solicitante:* ${task.requester || "N/A"} (${task.sector || "N/A"})\n` +
            ` *Responsável:* ${techName}\n` +
            (task.requesterPhone ? ` Notificação de início de atendimento enviada ao solicitante no WhatsApp.\n` : ``) +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            ` Ao finalizar, envie:\n` +
            `*concluir ${taskId} <sua resolução>*`
          );
          return json(res, 200, { status: "task_assigned", taskId, assignedTo: techName });
        }

        // 2. Comando: CONCLUIR <id> [resolução]
        const matchConcluir = text.match(/^(?:concluir|finalizar|resolver)\s+#?(\d+)(?:\s+([\s\S]*))?$/i);
        if (matchConcluir) {
          const taskId = parseInt(matchConcluir[1], 10);
          const resolution = (matchConcluir[2] || "").trim() || `Atendimento concluído via WhatsApp por ${senderPushName}`;
          const techName = senderPushName || "Técnico via WhatsApp";

          const updated = await dbUpdateTaskDone({
            id: taskId,
            username: techName,
            body: { done: true, resolutionText: resolution },
          });

          if (!updated) {
            await sendWhatsAppReply(replyTarget, ` Chamado *#${taskId}* não encontrado.`);
            return json(res, 200, { status: "task_not_found", taskId });
          }

          broadcastTaskUpdate("task_status", { id: taskId, done: true });

          await sendWhatsAppReply(
            replyTarget,
            ` *Chamado #${taskId} concluído!*\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            ` *Título:* ${updated.title}\n` +
            ` *Resolução:* ${resolution}\n` +
            (updated.requesterPhone ? ` Notificação de conclusão enviada ao solicitante no WhatsApp.` : ``)
          );
          return json(res, 200, { status: "task_completed", taskId });
        }

        // 3. Comando: STATUS <id>
        const matchStatus = text.match(/^(?:status|chamado)\s+#?(\d+)$/i);
        if (matchStatus) {
          const taskId = parseInt(matchStatus[1], 10);
          const { rows } = await query(
            `SELECT id, title, category, priority, requester, sector, status, resolution_text, created_at, completed_at
               FROM tasks WHERE id = $1 AND status != 'deleted' LIMIT 1`,
            [taskId]
          );
          if (!rows.length) {
            await sendWhatsAppReply(replyTarget, ` Chamado *#${taskId}* não encontrado.`);
            return json(res, 200, { status: "task_not_found", taskId });
          }
          const t = rows[0];
          const stLabel = t.status === "done" ? " Concluído" : "⏳ Em Aberto";
          await sendWhatsAppReply(
            replyTarget,
            ` *CHAMADO #${t.id} - TI.CSL*\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            ` *Título:* ${t.title}\n` +
            ` *Prioridade:* ${t.priority}\n` +
            ` *Setor:* ${t.sector || "N/A"}\n` +
            ` *Solicitante:* ${t.requester || "N/A"}\n` +
            ` *Status:* ${stLabel}\n` +
            (t.resolution_text ? ` *Resolução:* ${t.resolution_text}\n` : ``)
          );
          return json(res, 200, { status: "status_replied", taskId });
        }

        // 4. Comando: AJUDA / HELP
        if (/^(?:ajuda|help|comandos)$/i.test(text)) {
          await sendWhatsAppReply(
            replyTarget,
            ` *COMANDOS TI.CSL VIA WHATSAPP*\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            ` *assumir <id>* - Assume o atendimento de um chamado\n` +
            ` *concluir <id> <resolução>* - Finaliza o chamado com a solução\n` +
            ` *status <id>* - Consulta o andamento de um chamado\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Exemplo: *concluir 15 Feita troca do cabo de rede e verificado acesso.*`
          );
          return json(res, 200, { status: "help_sent" });
        }

        return json(res, 200, { status: "unhandled_message" });
      } catch (err) {
        log(` Erro no webhook Evolution API: ${err.message}`);
        return json(res, 500, { error: err.message });
      }
    }

    // ROTAS DE BI - autenticadas por API Key, sem sessão de usuário
    if (pathname.startsWith("/bi/")) {
      if (!checkBiAuth(req, res)) return;

      // GET /bi/closures - lista todos os fechamentos
      if (pathname === "/bi/closures" && method === "GET") {
        try {
          const closures = await dbListClosures();
          log(` BI: listou ${closures.length} fechamento(s)`);
          return json(res, 200, closures);
        } catch (e) {
          log(` /bi/closures erro: ${e.message}`);
          return json(res, 500, { error: "Erro ao listar fechamentos." });
        }
      }

      // GET /bi/closures/latest - último fechamento
      if (pathname === "/bi/closures/latest" && method === "GET") {
        try {
          const { rows } = await query(
            `SELECT id FROM day_closures ORDER BY closed_at DESC, id DESC LIMIT 1`
          );
          if (!rows.length) {
            return json(res, 404, { error: "Nenhum fechamento encontrado." });
          }
          const payload = await dbExportClosureJson(rows[0].id);
          log(` BI: exportou fechamento mais recente #${rows[0].id}`);
          return json(res, 200, payload);
        } catch (e) {
          log(` /bi/closures/latest erro: ${e.message}`);
          return json(res, 500, { error: "Erro ao exportar." });
        }
      }

      // GET /bi/closures/:id - fechamento específico por ID
      const biExportMatch = pathname.match(/^\/bi\/closures\/(\d+)$/);
      if (biExportMatch && method === "GET") {
        const cid = parseInt(biExportMatch[1], 10);
        try {
          const payload = await dbExportClosureJson(cid);
          if (!payload) {
            return json(res, 404, { error: `Fechamento #${cid} não encontrado.` });
          }
          log(` BI: exportou fechamento #${cid} (${payload.export_meta.task_count} chamados)`);
          return json(res, 200, payload);
        } catch (e) {
          log(` /bi/closures/${cid} erro: ${e.message}`);
          return json(res, 500, { error: "Erro ao exportar." });
        }
      }

      // GET /bi/tasks/all - todas as tasks concluídas (histórico completo)
      if (pathname === "/bi/tasks/all" && method === "GET") {
        try {
          const { rows } = await query(`
            SELECT
              t.id,
              t.title,
              t.description,
              t.category,
              t.priority,
              t.requester,
              t.sector,
              t.status,
              t.created_at          AS created_at,
              t.created_by          AS created_by,
              t.completed_at        AS completed_at,
              t.completed_by        AS completed_by,
              t.resolution_text     AS resolution_text,
              t.closure_id          AS closure_id,
              t.closed_in_batch_at  AS closed_in_batch_at,
              dc.closure_date::text AS closure_date,
              dc.closed_by          AS closure_closed_by
            FROM tasks t
            LEFT JOIN day_closures dc ON dc.id = t.closure_id
            WHERE t.status = 'done'
            ORDER BY t.completed_at DESC NULLS LAST, t.id DESC
          `);
          log(` BI: /tasks/all - ${rows.length} chamado(s)`);
          return json(res, 200, {
            export_meta: { system: "TI.CSL", exported_at: nowISO(), total: rows.length },
            tasks: rows,
          });
        } catch (e) {
          log(` /bi/tasks/all erro: ${e.message}`);
          return json(res, 500, { error: "Erro ao exportar." });
        }
      }

      return json(res, 404, {
        error: "Rota BI não encontrada.",
        rotas_disponiveis: [
          "GET /bi/closures",
          "GET /bi/closures/latest",
          "GET /bi/closures/:id",
          "GET /bi/tasks/all",
        ],
      });
    }

    // ROTAS /closures - requerem sessão
    if (pathname === "/closures/close-day" && method === "POST") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const result = await dbCloseDay(session.username);
        if (result.error) return json(res, 400, { error: result.error });

        broadcastTaskUpdate("day_closed", { closureId: result.closure.id });
        return json(res, 200, {
          ok: true,
          closure: result.closure,
          taskCount: result.taskCount,
          taskIds: result.taskIds,
          message: `Fechamento concluído: ${result.taskCount} chamado(s) no lote #${result.closure.id}.`,
        });
      } catch (e) {
        log(` /closures/close-day erro: ${e.message}`);
        return json(res, 500, { error: "Erro interno no fechamento. Nenhum dado foi alterado." });
      }
    }

    if (pathname === "/closures" && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        return json(res, 200, await dbListClosures());
      } catch (e) {
        return json(res, 500, { error: "Erro ao listar fechamentos." });
      }
    }

    const closureTasksMatch = pathname.match(/^\/closures\/(\d+)\/tasks$/);
    if (closureTasksMatch && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const cid = parseInt(closureTasksMatch[1], 10);
      try {
        const tasks = await dbGetClosureTasks(cid);
        return json(res, 200, tasks);
      } catch (e) {
        return json(res, 500, { error: "Erro ao buscar chamados do fechamento." });
      }
    }

    const closureExportMatch = pathname.match(/^\/closures\/(\d+)\/export$/);
    if (closureExportMatch && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const cid = parseInt(closureExportMatch[1], 10);
      try {
        const payload = await dbExportClosureJson(cid);
        if (!payload) return json(res, 404, { error: "Fechamento não encontrado." });
        const filename = `fechamento_${payload.export_meta.closure_date}_lote${cid}.json`;
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
        });
        return res.end(JSON.stringify(payload, null, 2), "utf8");
      } catch (e) {
        log(` /closures/${cid}/export erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao gerar exportação." });
      }
    }

    // - /export-day legacy (admin only) -
    if (pathname === "/export-day" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const { rows } = await query(
          `SELECT id, title, description, created_by, resolution_text
             FROM tasks
            WHERE status = 'done'
            ORDER BY id`
        );
        if (!rows.length) {
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          return res.end("Nenhuma tarefa concluída.");
        }
        const dateLabel = localDateISO();
        const SEP = "================================";
        const DIV = "--------------------------------";
        let content = `${SEP}\nRELATÓRIO DE CHAMADOS FINALIZADOS\nTI.CSL\nData: ${dateLabel}\n${SEP}\n`;
        for (const t of rows) {
          content += `\nTítulo: ${t.title}\nDescrição: ${t.description || "-"}\nAberto por: ${t.created_by || "-"}\nSolução: ${t.resolution_text || "-"}\n${DIV}\n`;
        }
        content += `\nTotal: ${rows.length}\nExportado por: ${session.username}\n`;
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": `attachment; filename="chamados_finalizados_${dateLabel}.txt"`,
        });
        return res.end(content, "utf8");
      } catch (e) {
        return json(res, 500, { error: "Erro ao exportar." });
      }
    }

    // - GET /stats - painel de indicadores e estatísticas -
    if (pathname === "/stats" && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const period = parsedUrl.searchParams.get("period") || "30";
        let dateFilterSql = "";
        if (period === "1") {
          dateFilterSql = "AND created_at >= CURRENT_DATE";
        } else if (period === "7") {
          dateFilterSql = "AND created_at >= NOW() - INTERVAL '7 days'";
        } else if (period === "30") {
          dateFilterSql = "AND created_at >= NOW() - INTERVAL '30 days'";
        }

        const [summaryRes, sectorRes, catRes, techRes] = await Promise.all([
          query(`
            SELECT
              COUNT(*) AS total,
              COUNT(*) FILTER (WHERE status = 'done') AS done,
              COUNT(*) FILTER (WHERE status = 'open') AS open,
              COUNT(*) FILTER (WHERE status = 'open' AND priority = 'Urgente') AS urgent,
              ROUND(AVG(EXTRACT(EPOCH FROM (completed_at - created_at)) / 60.0)
                FILTER (WHERE status = 'done' AND completed_at IS NOT NULL AND completed_at >= created_at)) AS avg_mins,
              ROUND(AVG(csat_rating)::numeric, 1) FILTER (WHERE csat_rating IS NOT NULL) AS avg_csat,
              COUNT(*) FILTER (WHERE csat_rating IS NOT NULL) AS csat_count
            FROM tasks
            WHERE status != 'deleted' ${dateFilterSql}
          `),
          query(`
            SELECT COALESCE(NULLIF(TRIM(sector), ''), 'Não informado') AS name, COUNT(*)::int AS total
            FROM tasks
            WHERE status != 'deleted' ${dateFilterSql}
            GROUP BY 1
            ORDER BY total DESC
            LIMIT 10
          `),
          query(`
            SELECT COALESCE(NULLIF(TRIM(category), ''), 'Outros') AS name, COUNT(*)::int AS total
            FROM tasks
            WHERE status != 'deleted' ${dateFilterSql}
            GROUP BY 1
            ORDER BY total DESC
            LIMIT 10
          `),
          query(`
            SELECT COALESCE(NULLIF(TRIM(completed_by), ''), 'Equipe TI') AS name, COUNT(*)::int AS total
            FROM tasks
            WHERE status = 'done' ${dateFilterSql}
            GROUP BY 1
            ORDER BY total DESC
            LIMIT 10
          `),
        ]);

        const s = summaryRes.rows[0] || {};
        return json(res, 200, {
          summary: {
            total: parseInt(s.total || 0, 10),
            done: parseInt(s.done || 0, 10),
            open: parseInt(s.open || 0, 10),
            urgent: parseInt(s.urgent || 0, 10),
            avgMinutes: s.avg_mins !== null && s.avg_mins !== undefined ? parseInt(s.avg_mins, 10) : null,
            avgCsat: s.avg_csat !== null && s.avg_csat !== undefined ? parseFloat(s.avg_csat) : null,
            csatCount: parseInt(s.csat_count || 0, 10),
          },
          bySector: sectorRes.rows,
          byCategory: catRes.rows,
          byTech: techRes.rows,
        });
      } catch (e) {
        log(` GET /stats erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao carregar estatísticas." });
      }
    }

    // - POST /reports/send-now - disparo manual de relatório (admin only) -
    if (pathname === "/reports/send-now" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const body = await parseBody(req).catch(() => ({}));
        const isWeekly = body && body.mode === "weekly";
        log(` Disparo manual de relatório (${isWeekly ? "SEMANAL" : "DIÁRIO"}) solicitado por ${session.username}`);
        const result = isWeekly ? await sendWeeklyReport() : await sendDailyReport();
        if (!result || result.ok === false) {
          return json(res, 500, {
            error: (result && result.error) || "Falha ao enviar o relatório por e-mail.",
          });
        }
        return json(res, 200, {
          ok: true,
          message: `Relatório ${isWeekly ? "semanal" : "diário"} enviado (${result.concluidosHoje} concluídos / ${result.pendentes} pendentes).`,
        });
      } catch (e) {
        log(` /reports/send-now erro: ${e.message}`);
        return json(res, 500, { error: e.message });
      }
    }

    // ROTAS /equipments - Catálogo editável de Equipamentos / IPs / AnyDesk
    if (pathname === "/equipments/ping" && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
        const payload = await performEquipmentsPing({ isBackground: false, force });
        return json(res, 200, payload);
      } catch (e) {
        log(` GET /equipments/ping erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao testar ping dos equipamentos." });
      }
    }

    // - GET /equipments/outages - Histórico de Incidentes e MTTR -
    if (pathname === "/equipments/outages" && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const { rows: outages } = await query(`
          SELECT o.id,
                 o.equipment_id AS "equipmentId",
                 e.name AS "equipmentName",
                 e.sector,
                 e.ip,
                 e.type,
                 e.is_critical AS "isCritical",
                 o.started_at AS "startedAt",
                 o.ended_at AS "endedAt",
                 o.duration_seconds AS "durationSeconds",
                 o.reason
            FROM equipment_outages o
            JOIN equipments e ON e.id = o.equipment_id
           ORDER BY o.started_at DESC
           LIMIT 100
        `);

        const { rows: statRows } = await query(`
          SELECT
            COUNT(*)::int AS "totalOutages30d",
            COUNT(*) FILTER (WHERE ended_at IS NULL)::int AS "openOutagesCount",
            COALESCE(ROUND(AVG(duration_seconds) FILTER (WHERE ended_at IS NOT NULL) / 60.0, 1), 0)::float AS "mttrMinutes"
          FROM equipment_outages
          WHERE started_at >= NOW() - INTERVAL '30 days'
        `);

        const stats = statRows[0] || { totalOutages30d: 0, openOutagesCount: 0, mttrMinutes: 0 };

        const { rows: topRows } = await query(`
          SELECT e.name, COUNT(*)::int AS count
            FROM equipment_outages o
            JOIN equipments e ON e.id = o.equipment_id
           WHERE o.started_at >= NOW() - INTERVAL '30 days'
           GROUP BY e.id, e.name
           ORDER BY count DESC
           LIMIT 1
        `);

        stats.topOffender = topRows.length > 0 ? `${topRows[0].name} (${topRows[0].count}x)` : "Nenhum";

        return json(res, 200, { outages, stats });
      } catch (e) {
        log(` GET /equipments/outages erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao buscar incidentes do NOC: " + e.message });
      }
    }

    if (pathname === "/equipments" && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const { rows } = await query(`
          SELECT e.id, e.name, e.sector, e.type, e.ip, e.anydesk, e.notes, e.port,
                 e.parent_id AS "parentId",
                 p.name AS "parentName",
                 e.latency_history AS "latencyHistory",
                 e.is_critical AS "isCritical",
                 COALESCE(e.pings_total, 0) AS "pingsTotal",
                 COALESCE(e.pings_success, 0) AS "pingsSuccess",
                 COALESCE(e.fail_count, 0) AS "failCount",
                 COALESCE(e.last_notified_status, 'online') AS "lastNotifiedStatus",
                 e.last_seen_at AS "lastSeenAt",
                 COALESCE(e.schedule_mode, '24x7') AS "scheduleMode",
                 COALESCE(e.work_start, '07:00') AS "workStart",
                 COALESCE(e.work_end, '19:00') AS "workEnd",
                 COALESCE(e.work_days, '1,2,3,4,5') AS "workDays",
                 e.updated_at AS "updatedAt", e.updated_by AS "updatedBy"
            FROM equipments e
            LEFT JOIN equipments p ON p.id = e.parent_id
           ORDER BY e.sector ASC, e.name ASC, e.id DESC
        `);
        const rowsWithUptime = rows.map(r => {
          const total = Number(r.pingsTotal || 0);
          const success = Number(r.pingsSuccess || 0);
          let hist = [];
          try {
            hist = Array.isArray(r.latencyHistory) ? r.latencyHistory : JSON.parse(r.latencyHistory || "[]");
          } catch {}
          return {
            ...r,
            uptimePercent: total > 0 ? Math.round((success / total) * 100) : 100,
            latencyHistory: hist,
          };
        });
        return json(res, 200, rowsWithUptime);
      } catch (e) {
        log(` GET /equipments erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao listar equipamentos." });
      }
    }

    if (pathname === "/equipments" && method === "POST") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const body = await parseBody(req);
        const name = String(body.name || "").trim().slice(0, 120);
        const sector = String(body.sector || "Outros").trim().slice(0, 80) || "Outros";
        const type = String(body.type || "Computador").trim().slice(0, 50) || "Computador";
        const ip = String(body.ip || "").trim().slice(0, 80) || null;
        const anydesk = String(body.anydesk || "").trim().slice(0, 80) || null;
        const notes = String(body.notes || "").trim().slice(0, 600) || null;
        const port = body.port && Number(body.port) > 0 ? parseInt(body.port, 10) : null;
        const isCritical = Boolean(body.isCritical || body.is_critical);
        const parentId = body.parentId && Number(body.parentId) > 0 ? parseInt(body.parentId, 10) : null;
        const scheduleMode = ["24x7", "business", "custom"].includes(body.scheduleMode) ? body.scheduleMode : "24x7";
        const workStart = String(body.workStart || "07:00").slice(0, 10);
        const workEnd = String(body.workEnd || "19:00").slice(0, 10);
        const workDays = String(body.workDays || "1,2,3,4,5").slice(0, 30);

        if (!name) return json(res, 400, { error: "Informe o nome/identificação do equipamento." });

        const { rows } = await query(
          `INSERT INTO equipments (name, sector, type, ip, anydesk, notes, port, is_critical, parent_id, schedule_mode, work_start, work_end, work_days, updated_at, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), $14)
           RETURNING id, name, sector, type, ip, anydesk, notes, port, is_critical AS "isCritical", parent_id AS "parentId", schedule_mode AS "scheduleMode", work_start AS "workStart", work_end AS "workEnd", work_days AS "workDays", updated_at AS "updatedAt", updated_by AS "updatedBy"`,
          [name, sector, type, ip, anydesk, notes, port, isCritical, parentId, scheduleMode, workStart, workEnd, workDays, session.username]
        );
        log(` Equipamento "${name}" (${sector}) cadastrado por ${session.username}${isCritical ? " [CRÍTICO]" : ""}`);
        await logAudit(session, {
          category: "EQUIPMENT",
          action: "EQUIPMENT_CREATE",
          targetId: String(rows[0].id),
          targetIp: ip,
          details: { name, sector, type, isCritical },
          status: "SUCCESS"
        });
        return json(res, 201, rows[0]);
      } catch (e) {
        log(` POST /equipments erro: ${e.message}`);
        return json(res, 400, { error: e.message || "Erro ao cadastrar equipamento." });
      }
    }

    // GET /equipments/:id/rdp - Gera e baixa arquivo de conexão RDP do Windows (mstsc)
    const rdpMatch = pathname.match(/^\/equipments\/(\d+)\/rdp$/);
    if (rdpMatch && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const eqId = parseInt(rdpMatch[1], 10);
      try {
        const { rows } = await query(`SELECT id, name, ip FROM equipments WHERE id = $1`, [eqId]);
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        const eq = rows[0];
        if (!eq.ip || !eq.ip.trim()) return json(res, 400, { error: "Equipamento sem endereço IP cadastrado." });

        const cleanIp = eq.ip.trim();
        const cleanName = (eq.name || cleanIp).replace(/[^a-zA-Z0-9_\-]/g, "_");
        const rdpContent = [
          `full address:s:${cleanIp}`,
          `prompt for credentials:i:1`,
          `administrative session:i:1`,
          `screen mode id:i:2`,
          `use multimon:i:0`,
          `desktopwidth:i:1920`,
          `desktopheight:i:1080`,
          `session bpp:i:32`,
          `compression:i:1`,
          `keyboardhook:i:2`,
          `audiomode:i:0`,
          `redirectclipboard:i:1`,
          `autoreconnection enabled:i:1`,
          `authentication level:i:2`,
          `enablecredsspsupport:i:1`
        ].join("\r\n") + "\r\n";

        res.writeHead(200, {
          "Content-Type": "application/x-rdp",
          "Content-Disposition": `attachment; filename="CSL_${cleanName}.rdp"`,
          "Content-Length": Buffer.byteLength(rdpContent, "utf8"),
          "Cache-Control": "no-store",
        });
        return res.end(rdpContent);
      } catch (e) {
        log(` GET /equipments/${eqId}/rdp erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao gerar arquivo RDP." });
      }
    }

    const diagMatch = pathname.match(/^\/equipments\/(\d+)\/diagnose$/);
    if (diagMatch && method === "POST") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const eqId = parseInt(diagMatch[1], 10);
      try {
        const { rows } = await query(`SELECT id, name, sector, type, ip, port, anydesk FROM equipments WHERE id = $1`, [eqId]);
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        const eq = rows[0];
        if (!eq.ip || !eq.ip.trim()) return json(res, 400, { error: "Equipamento não possui endereço IP cadastrado." });

        const cleanIp = eq.ip.trim();
        const startDiag = Date.now();

        // 1. Ping detalhado com 3 pacotes
        const isWin = process.platform === "win32";
        const pingArgs = isWin ? ["-n", "3", "-w", "1000", cleanIp] : ["-c", "3", "-W", "1", cleanIp];
        const pingPromise = new Promise(resolve => {
          execFile("ping", pingArgs, { timeout: 4000 }, (err, stdout, stderr) => {
            resolve({
              raw: (stdout || stderr || "").trim(),
              ok: !err,
            });
          });
        });

        // 2. Teste de Porta TCP se configurada
        const portPromise = eq.port && Number(eq.port) > 0
          ? checkTcpPort(cleanIp, eq.port, 2000)
          : Promise.resolve(null);

        // 3. DNS Lookup Reverso
        const dnsPromise = new Promise(resolve => {
          const dns = require("dns");
          dns.reverse(cleanIp, (err, hostnames) => {
            if (err || !hostnames || !hostnames.length) resolve(null);
            else resolve(hostnames[0]);
          });
        });

        // 4. Traceroute rápido (até 4 saltos)
        const tracePromise = new Promise(resolve => {
          const traceCmd = isWin ? "tracert" : "tracepath";
          const traceArgs = isWin ? ["-d", "-h", "4", "-w", "600", cleanIp] : ["-n", "-m", "4", cleanIp];
          execFile(traceCmd, traceArgs, { timeout: 4500 }, (err, stdout) => {
            resolve((stdout || "").trim() || "Traceroute não retornou saltos intermediários.");
          });
        });

        const [pingDetail, portStatus, hostname, traceOutput] = await Promise.all([
          pingPromise,
          portPromise,
          dnsPromise,
          tracePromise,
        ]);

        const durationMs = Date.now() - startDiag;
        log(` Diagnóstico executado para #${eq.id} (${eq.name} - ${cleanIp}) por ${session.username} em ${durationMs}ms`);

        return json(res, 200, {
          equipment: eq,
          hostname,
          ping: pingDetail,
          port: portStatus ? { port: eq.port, ...portStatus } : null,
          traceroute: traceOutput,
          durationMs,
          checkedAt: nowISO(),
        });
      } catch (e) {
        log(` POST /equipments/${eqId}/diagnose erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao executar diagnóstico: " + e.message });
      }
    }

    
    // - POST /equipments/:id/action - Ações Rápidas em 1 Clique (Spooler, DNS, Limpeza, Reboot, Mensagem)
    const actionMatch = pathname.match(/^\/equipments\/(\d+)\/action$/);
    if (actionMatch && method === "POST") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const eqId = parseInt(actionMatch[1], 10);
      try {
        const { rows } = await query(`SELECT id, name, sector, type, ip, port, anydesk FROM equipments WHERE id = $1`, [eqId]);
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        const eq = rows[0];
        if (!eq.ip || !eq.ip.trim()) return json(res, 400, { error: "Equipamento não possui endereço IP cadastrado para ações remotas." });

        const body = await parseBody(req);
        const action = String(body.action || "").trim().toLowerCase();
        const validActions = ["spooler", "flushdns", "clean_temp", "reboot", "msg"];
        if (!validActions.includes(action)) {
          return json(res, 400, { error: `Ação inválida. Ações permitidas: ${validActions.join(", ")}` });
        }

        // Sanitização estrita de mensagem e parâmetros
        let cleanMessage = String(body.message || "").replace(/[\r\n\x00-\x1F\x7F`$&|;<>"]/g, " ").trim();
        if (cleanMessage.length > 150) cleanMessage = cleanMessage.slice(0, 150);
        if (!cleanMessage && action === "msg") cleanMessage = "A equipe de TI da Casa São Luiz está realizando uma manutenção preventiva.";

        const cleanIp = eq.ip.trim();
        const cleanAnydesk = (eq.anydesk || "").replace(/\s+/g, "").trim();

        let agent = findAgentForEquipment(eq);

        const isAgentOnline = agent && (Date.now() - agent.lastSeen < 30000);

        if (!isAgentOnline) {
          const isWin = process.platform === "win32";
          const pingArgs = isWin ? ["-n", "1", "-w", "1000", cleanIp] : ["-c", "1", "-W", "1", cleanIp];
          const pingOk = await new Promise(resolve => {
            execFile("ping", pingArgs, { timeout: 1500 }, (err) => resolve(!err));
          });

          if (!pingOk) {
            return json(res, 503, {
              ok: false,
              offline: true,
              error: `Computador "${eq.name}" (${cleanIp}) está desligado ou sem resposta ao ping.`,
            });
          }

          return json(res, 503, {
            ok: false,
            needsAgent: true,
            error: `Computador online na rede, mas o Agente CSL de Ações Rápidas não está ativo nesta máquina.`,
            suggestion: `Execute o instalador oficial com Agente ou conecte via RustDesk.`,
            ip: cleanIp,
          });
        }

        const commandId = `cmd_${++cslCommandSeq}_${Date.now()}`;
        const cmdPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            cslPendingCommands.delete(commandId);
            reject(new Error("Tempo limite esgotado (timeout de 12s). O computador demorou para responder."));
          }, 12000);

          cslPendingCommands.set(commandId, {
            id: commandId,
            equipmentId: eq.id,
            targetIp: agent.ip,
            action,
            params: { message: cleanMessage },
            createdAt: Date.now(),
            resolve,
            reject,
            timer,
          });
        });

        const result = await cmdPromise;
        log(` Ação rápida [${action}] executada em #${eq.id} (${eq.name} - ${agent.ip}) por ${session.username} em ${result.durationMs || 0}ms`);

        // Trilha de Auditoria
        await logAudit(session, {
          category: "NOC_ACTION",
          action: `QUICK_ACTION_${action.toUpperCase()}`,
          targetId: String(eq.id),
          targetIp: agent.ip,
          details: {
            action,
            equipmentName: eq.name,
            sector: eq.sector,
            output: result.output,
            durationMs: result.durationMs,
          },
          status: "SUCCESS",
        });

        return json(res, 200, {
          ok: true,
          action,
          output: result.output,
          durationMs: result.durationMs,
          equipment: { id: eq.id, name: eq.name, ip: cleanIp },
          telemetry: {
            diskFreeGb: agent.diskFreeGb,
            diskTotalGb: agent.diskTotalGb,
            ramFreeGb: agent.ramFreeGb,
            ramTotalGb: agent.ramTotalGb,
            osVersion: agent.osVersion,
          },
        });
      } catch (err) {
        log(` Erro na ação rápida: ${err.message}`);
        await logAudit(session, {
          category: "NOC_ACTION",
          action: `QUICK_ACTION_FAILED`,
          targetId: String(eqId),
          details: { error: err.message },
          status: "FAILURE",
        });
        return json(res, 500, { ok: false, error: err.message });
      }
    }

    // - POST /equipments/:id/remote-launch - Inicialização Segura de Acesso Remoto -
    const remoteLaunchMatch = pathname.match(/^\/equipments\/(\d+)\/remote-launch$/);
    if (remoteLaunchMatch && method === "POST") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const eqId = parseInt(remoteLaunchMatch[1], 10);
      try {
        const { rows } = await query(`SELECT id, name, sector, type, ip, anydesk FROM equipments WHERE id = $1`, [eqId]);
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        const eq = rows[0];

        const body = await parseBody(req).catch(() => ({}));
        const tool = String(body.tool || "rustdesk").toLowerCase().trim();

        const cleanIp = (eq.ip || "").trim();
        const cleanAnydesk = (eq.anydesk || "").replace(/\s+/g, "").trim();
        const target = cleanAnydesk || cleanIp;

        if (!target) {
          return json(res, 400, { error: "Equipamento não possui endereço IP ou ID de RustDesk/AnyDesk cadastrado." });
        }

        let launchUrl = "";
        if (tool === "rustdesk") {
          const password = RUSTDESK_DEFAULT_PASSWORD;
          launchUrl = `rustdesk://${target}?password=${encodeURIComponent(password)}`;
        } else if (tool === "anydesk") {
          launchUrl = `anydesk:${target}`;
        } else if (tool === "rdp") {
          launchUrl = `rdp://${cleanIp || target}`;
        } else if (tool === "vnc") {
          launchUrl = `vnc://${cleanIp || target}:5900`;
        } else {
          return json(res, 400, { error: `Ferramenta remota desconhecida: ${tool}` });
        }

        // Grava na Trilha de Auditoria
        await logAudit(session, {
          category: "REMOTE_ACCESS",
          action: "REMOTE_LAUNCH",
          targetId: String(eq.id),
          targetIp: cleanIp || target,
          details: {
            tool,
            target,
            equipmentName: eq.name,
            sector: eq.sector,
          },
          status: "SUCCESS"
        });

        log(` Acesso remoto seguro [${tool.toUpperCase()}] acionado em #${eq.id} (${eq.name} - ${target}) por ${session.username}`);

        return json(res, 200, {
          ok: true,
          tool,
          target,
          launchUrl,
          equipmentName: eq.name,
        });
      } catch (err) {
        log(` Erro ao gerar inicialização remota segura: ${err.message}`);
        return json(res, 500, { error: err.message });
      }
    }

    // - POST /remote-launch - Cofre de Senha Remota para Chamados / Alvos Diretos (Sem senha exposta no HTML) -
    if (pathname === "/remote-launch" && method === "POST") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const body = await parseBody(req).catch(() => ({}));
        const tool = String(body.tool || "rustdesk").toLowerCase().trim();
        const cleanIp = String(body.ip || "").trim();
        const cleanAnydesk = String(body.anydesk || "").replace(/\s+/g, "").trim();
        const target = cleanAnydesk || cleanIp;
        const equipmentName = String(body.name || target || "Dispositivo").trim().slice(0, 120);
        const sector = String(body.sector || "Geral").trim().slice(0, 80);
        const taskId = body.taskId ? String(body.taskId) : null;

        if (!target || !/^[a-zA-Z0-9._-]+$/.test(target)) {
          return json(res, 400, { error: "Alvo remoto (IP ou ID RustDesk/AnyDesk) ausente ou inválido." });
        }

        let launchUrl = "";
        if (tool === "rustdesk") {
          const password = RUSTDESK_DEFAULT_PASSWORD;
          launchUrl = `rustdesk://${target}?password=${encodeURIComponent(password)}`;
        } else if (tool === "anydesk") {
          launchUrl = `anydesk:${target}`;
        } else if (tool === "rdp") {
          launchUrl = `rdp://${cleanIp || target}`;
        } else if (tool === "vnc") {
          launchUrl = `vnc://${cleanIp || target}:5900`;
        } else {
          return json(res, 400, { error: `Ferramenta remota desconhecida: ${tool}` });
        }

        await logAudit(session, {
          category: "REMOTE_ACCESS",
          action: "REMOTE_LAUNCH",
          targetId: taskId ? `task:${taskId}` : target,
          targetIp: cleanIp || target,
          details: {
            tool,
            target,
            equipmentName,
            sector,
            taskId,
          },
          status: "SUCCESS",
        });

        log(` Acesso remoto seguro [${tool.toUpperCase()}] acionado em (${equipmentName} - ${target}) por ${session.username}`);

        return json(res, 200, {
          ok: true,
          tool,
          target,
          launchUrl,
          equipmentName,
        });
      } catch (err) {
        log(` Erro em POST /remote-launch: ${err.message}`);
        return json(res, 500, { error: err.message });
      }
    }

    // GET /equipments/:id/telemetry - Retorna telemetria do Agente CSL em tempo real
    const telemMatch = pathname.match(/^\/equipments\/(\d+)\/telemetry$/);
    if (telemMatch && method === "GET") {
      if (!requireAuth(session, res)) return;
      const eqId = parseInt(telemMatch[1], 10);
      try {
        const { rows } = await query(`SELECT id, name, ip, anydesk FROM equipments WHERE id = $1`, [eqId]);
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        const eq = rows[0];
        const cleanIp = (eq.ip || "").trim();
        let agent = findAgentForEquipment(eq);

        const isOnline = agent && (Date.now() - agent.lastSeen < 30000);
        return json(res, 200, {
          equipmentId: eq.id,
          agentConnected: Boolean(isOnline),
          telemetry: isOnline ? agent : null,
        });
      } catch (err) {
        return json(res, 500, { error: err.message });
      }
    }

    // POST /api/agent/heartbeat - Heartbeat periódico do Agente CSL
    if (pathname === "/api/agent/heartbeat" && method === "POST") {
      try {
        const token = req.headers["x-csl-agent-token"] || (req.headers["authorization"] ? req.headers["authorization"].replace(/^Bearer\s+/i, "") : null);
        if (!CSL_AGENT_TOKEN || !token || !safeEqualString(token, CSL_AGENT_TOKEN)) {
          logAgentAuthFailureThrottled(req, "Heartbeat rejeitado: Token ausente ou inválido no cabeçalho X-CSL-Agent-Token");
          return json(res, 401, { error: "Não autorizado: CSL_AGENT_TOKEN ausente ou incorreto." });
        }

        const body = await parseBody(req);
        const clientIp = (body.ip || getClientIp(req) || "").trim();
        if (clientIp) agentAuthFailCooldown.delete(clientIp);
        const hostname = (body.hostname || "").trim().toUpperCase();
        const rustdeskId = String(body.rustdeskId || "").replace(/\s+/g, "").trim();

        const agentData = {
          ip: clientIp,
          hostname,
          rustdeskId,
          diskFreeGb: Number(body.diskFreeGb || 0),
          diskTotalGb: Number(body.diskTotalGb || 0),
          ramFreeGb: Number(body.ramFreeGb || 0),
          ramTotalGb: Number(body.ramTotalGb || 0),
          osVersion: String(body.osVersion || "Windows"),
          lastSeen: Date.now(),
        };

        if (clientIp) cslAgentRegistry.set(clientIp, agentData);
        if (hostname) cslAgentRegistry.set(hostname, agentData);
        if (rustdeskId) cslAgentRegistry.set(rustdeskId, agentData);

        // Se o equipamento tiver RustDesk ID correspondente e o IP na base estiver desatualizado, sincroniza automaticamente
        if (rustdeskId && clientIp) {
          query(`UPDATE equipments SET ip = $1 WHERE anydesk = $2 AND (ip IS NULL OR ip != $1)`, [clientIp, rustdeskId]).catch(() => {});
        }

        let pendingCmd = null;
        for (const [cmdId, cmd] of cslPendingCommands.entries()) {
          if (!cmd.dispatched && (
            cmd.targetIp === clientIp ||
            (hostname && cmd.targetIp === hostname) ||
            (rustdeskId && cmd.targetIp === rustdeskId)
          )) {
            pendingCmd = cmd;
            cmd.dispatched = true;
            break;
          }
        }

        if (pendingCmd) {
          return json(res, 200, {
            commandId: pendingCmd.id,
            action: pendingCmd.action,
            params: pendingCmd.params,
          });
        }

        return json(res, 200, { ok: true, active: true });
      } catch (err) {
        return json(res, 500, { error: err.message });
      }
    }

    // POST /api/agent/result - Retorno de execução de comando do Agente CSL
    if (pathname === "/api/agent/result" && method === "POST") {
      try {
        const token = req.headers["x-csl-agent-token"] || (req.headers["authorization"] ? req.headers["authorization"].replace(/^Bearer\s+/i, "") : null);
        if (!CSL_AGENT_TOKEN || !token || !safeEqualString(token, CSL_AGENT_TOKEN)) {
          logAgentAuthFailureThrottled(req, "Resultado de comando rejeitado: Token ausente ou inválido");
          return json(res, 401, { error: "Não autorizado: CSL_AGENT_TOKEN ausente ou incorreto." });
        }

        const body = await parseBody(req);
        const { commandId, ok, output, error, durationMs } = body;
        const cmd = cslPendingCommands.get(commandId);
        if (cmd) {
          clearTimeout(cmd.timer);
          cslPendingCommands.delete(commandId);
          if (ok) {
            cmd.resolve({ ok: true, output: output || "Ação executada com sucesso.", durationMs: Number(durationMs || 0) });
          } else {
            cmd.reject(new Error(error || "Falha ao executar ação no computador de destino."));
          }
          broadcastQuickAction({
            equipmentId: cmd.equipmentId,
            action: cmd.action,
            ok: Boolean(ok),
            output,
            error,
            durationMs,
          });
        }
        return json(res, 200, { ok: true });
      } catch (err) {
        return json(res, 500, { error: err.message });
      }
    }

    if (pathname === "/network/scan" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const body = await parseBody(req);
        let baseSubnet = String(body.subnet || "").trim();

        if (!baseSubnet || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(baseSubnet)) {
          const { rows: ipRows } = await query(`SELECT ip FROM equipments WHERE ip IS NOT NULL LIMIT 1`);
          if (ipRows.length && ipRows[0].ip) {
            const parts = ipRows[0].ip.split(".");
            if (parts.length === 4) baseSubnet = `${parts[0]}.${parts[1]}.${parts[2]}`;
          }
          if (!baseSubnet) baseSubnet = "192.168.2";
        }

        const startHost = Math.max(1, Math.min(254, parseInt(body.start || 1, 10)));
        const endHost = Math.max(startHost, Math.min(254, parseInt(body.end || 254, 10)));

        const { rows: registeredRows } = await query(`SELECT id, name, sector, type, ip FROM equipments WHERE ip IS NOT NULL`);
        const registeredMap = new Map();
        registeredRows.forEach(r => {
          if (r.ip) registeredMap.set(r.ip.trim(), r);
        });

        const ipsToScan = [];
        for (let i = startHost; i <= endHost; i++) {
          ipsToScan.push(`${baseSubnet}.${i}`);
        }

        const batchSize = 25;
        const scanResults = [];

        for (let i = 0; i < ipsToScan.length; i += batchSize) {
          const batch = ipsToScan.slice(i, i + batchSize);
          const batchPings = await Promise.all(
            batch.map(async ip => {
              const res = await pingHostOnce(ip);
              return { ip, ...res };
            })
          );

          for (const item of batchPings) {
            if (item.online) {
              const reg = registeredMap.get(item.ip);
              scanResults.push({
                ip: item.ip,
                online: true,
                latencyMs: item.latencyMs,
                registered: Boolean(reg),
                equipment: reg ? { id: reg.id, name: reg.name, sector: reg.sector, type: reg.type } : null,
              });

              // Radar de Dispositivos Desconhecidos
              if (!reg) {
                const prev = rogueDevicesMap.get(item.ip);
                rogueDevicesMap.set(item.ip, {
                  ip: item.ip,
                  latencyMs: item.latencyMs,
                  firstSeen: prev ? prev.firstSeen : Date.now(),
                  lastSeen: Date.now(),
                });
              }
            }
          }
        }

        const unregistered = scanResults.filter(r => !r.registered);
        log(` [SCAN REDE] Varredura na sub-rede ${baseSubnet}.${startHost}-${endHost}: ${scanResults.length} ativos, ${unregistered.length} novos.`);

        // Grava auditoria da varredura
        await logAudit(session, {
          category: "NETWORK",
          action: "NETWORK_SCAN",
          targetIp: `${baseSubnet}.${startHost}-${endHost}`,
          details: {
            subnet: baseSubnet,
            range: `${startHost}-${endHost}`,
            totalScanned: ipsToScan.length,
            aliveCount: scanResults.length,
            unregisteredCount: unregistered.length,
          },
          status: "SUCCESS"
        });

        return json(res, 200, {
          subnet: baseSubnet,
          range: `${startHost}-${endHost}`,
          totalScanned: ipsToScan.length,
          aliveCount: scanResults.length,
          unregisteredCount: unregistered.length,
          results: scanResults,
        });
      } catch (e) {
        log(` POST /network/scan erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao varrer rede local: " + e.message });
      }
    }

    // - ROTAS DO RADAR DE INTRUSÃO & DISPOSITIVOS DESCONHECIDOS -
    if (pathname === "/noc/rogue-devices" && method === "GET") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const { rows } = await query(`SELECT ip FROM equipments WHERE ip IS NOT NULL`);
        const registeredIps = new Set(rows.map(r => (r.ip || "").trim()).filter(Boolean));
        for (const ip of rogueDevicesMap.keys()) {
          if (registeredIps.has(ip)) {
            rogueDevicesMap.delete(ip);
          }
        }

        const devices = Array.from(rogueDevicesMap.values()).sort((a, b) => b.lastSeen - a.lastSeen);
        return json(res, 200, {
          ok: true,
          count: devices.length,
          devices
        });
      } catch (err) {
        return json(res, 500, { error: err.message });
      }
    }

    if (pathname === "/noc/rogue-devices/register" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const body = await parseBody(req);
        const ip = String(body.ip || "").trim();
        const name = String(body.name || `Dispositivo ${ip}`).trim().slice(0, 120);
        const sector = String(body.sector || "Geral").trim().slice(0, 80);
        const type = String(body.type || "Computador").trim().slice(0, 50);

        if (!ip || !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
          return json(res, 400, { error: "Endereço IP inválido para cadastro." });
        }

        const { rows } = await query(
          `INSERT INTO equipments (name, sector, type, ip, updated_at, updated_by)
           VALUES ($1, $2, $3, $4, NOW(), $5)
           RETURNING id, name, sector, type, ip`,
          [name, sector, type, ip, session.username]
        );

        rogueDevicesMap.delete(ip);

        await logAudit(session, {
          category: "EQUIPMENT",
          action: "ROGUE_DEVICE_REGISTER",
          targetId: String(rows[0].id),
          targetIp: ip,
          details: `Dispositivo desconhecido cadastrado no inventário: ${name} (${sector})`,
          status: "SUCCESS"
        });

        return json(res, 200, { ok: true, equipment: rows[0] });
      } catch (err) {
        return json(res, 500, { error: err.message });
      }
    }

    if (pathname === "/noc/rogue-devices/dismiss" && method === "POST") {
      if (!requireRole(session, res, "admin")) return;
      try {
        const body = await parseBody(req);
        const ip = String(body.ip || "").trim();
        if (ip) {
          rogueDevicesMap.delete(ip);
          await logAudit(session, {
            category: "SECURITY",
            action: "ROGUE_DEVICE_DISMISS",
            targetIp: ip,
            details: "Alerta de dispositivo desconhecido dispensado pelo técnico",
            status: "SUCCESS"
          });
        }
        return json(res, 200, { ok: true });
      } catch (err) {
        return json(res, 500, { error: err.message });
      }
    }

    const eqMatch = pathname.match(/^\/equipments\/(\d+)$/);
    if (eqMatch && method === "PUT") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const eqId = parseInt(eqMatch[1], 10);
      try {
        const body = await parseBody(req);
        const name = String(body.name || "").trim().slice(0, 120);
        const sector = String(body.sector || "Outros").trim().slice(0, 80) || "Outros";
        const type = String(body.type || "Computador").trim().slice(0, 50) || "Computador";
        const ip = String(body.ip || "").trim().slice(0, 80) || null;
        const anydesk = String(body.anydesk || "").trim().slice(0, 80) || null;
        const notes = String(body.notes || "").trim().slice(0, 600) || null;
        const port = body.port && Number(body.port) > 0 ? parseInt(body.port, 10) : null;
        const isCritical = Boolean(body.isCritical || body.is_critical);
        const parentId = body.parentId && Number(body.parentId) > 0 ? parseInt(body.parentId, 10) : null;
        const scheduleMode = ["24x7", "business", "custom"].includes(body.scheduleMode) ? body.scheduleMode : "24x7";
        const workStart = String(body.workStart || "07:00").slice(0, 10);
        const workEnd = String(body.workEnd || "19:00").slice(0, 10);
        const workDays = String(body.workDays || "1,2,3,4,5").slice(0, 30);

        if (!name) return json(res, 400, { error: "Informe o nome/identificação do equipamento." });

        const { rows } = await query(
          `UPDATE equipments
              SET name = $1, sector = $2, type = $3, ip = $4, anydesk = $5, notes = $6,
                  port = $7, is_critical = $8, parent_id = $9,
                  schedule_mode = $10, work_start = $11, work_end = $12, work_days = $13,
                  updated_at = NOW(), updated_by = $14
            WHERE id = $15
            RETURNING id, name, sector, type, ip, anydesk, notes, port, is_critical AS "isCritical", parent_id AS "parentId", schedule_mode AS "scheduleMode", work_start AS "workStart", work_end AS "workEnd", work_days AS "workDays", updated_at AS "updatedAt", updated_by AS "updatedBy"`,
          [name, sector, type, ip, anydesk, notes, port, isCritical, parentId, scheduleMode, workStart, workEnd, workDays, session.username, eqId]
        );
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        log(` Equipamento #${eqId} ("${name}") editado por ${session.username}${isCritical ? " [CRÍTICO]" : ""}`);
        await logAudit(session, {
          category: "EQUIPMENT",
          action: "EQUIPMENT_UPDATE",
          targetId: String(eqId),
          targetIp: ip,
          details: { name, sector, type, isCritical },
          status: "SUCCESS"
        });
        return json(res, 200, rows[0]);
      } catch (e) {
        log(` PUT /equipments/${eqId} erro: ${e.message}`);
        return json(res, 400, { error: e.message || "Erro ao atualizar equipamento." });
      }
    }

    if (eqMatch && method === "DELETE") {
      if (!requireRole(session, res, "admin")) return;
      const eqId = parseInt(eqMatch[1], 10);
      try {
        const { rows } = await query(
          `DELETE FROM equipments WHERE id = $1 RETURNING id, name`,
          [eqId]
        );
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        log(` Equipamento #${eqId} ("${rows[0].name}") excluído por ${session.username}`);
        await logAudit(session, {
          category: "EQUIPMENT",
          action: "EQUIPMENT_DELETE",
          targetId: String(eqId),
          details: { name: rows[0].name },
          status: "SUCCESS"
        });
        return json(res, 200, { ok: true, id: eqId });
      } catch (e) {
        log(` DELETE /equipments/${eqId} erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao excluir equipamento." });
      }
    }

    const eqSinglePingMatch = pathname.match(/^\/equipments\/(\d+)\/ping$/);
    if (eqSinglePingMatch && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const eqId = parseInt(eqSinglePingMatch[1], 10);
      try {
        const { rows } = await query(
          `SELECT id, name, sector, type, ip, port, is_critical AS "isCritical", last_seen_at AS "lastSeenAt" FROM equipments WHERE id = $1`,
          [eqId]
        );
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        const eq = rows[0];
        if (!eq.ip || !eq.ip.trim()) {
          return json(res, 400, { error: "Equipamento sem IP configurado." });
        }
        const cleanIp = eq.ip.trim();
        const hasPort = eq.port && Number(eq.port) > 0;
        let portStatus = null;
        if (hasPort) {
          portStatus = await checkTcpPort(cleanIp, Number(eq.port));
        }
        let pingRes;
        if (portStatus && portStatus.open) {
          pingRes = { online: true, latencyMs: portStatus.latencyMs || 1 };
        } else {
          pingRes = await pingIpAddress(cleanIp);
        }
        const isOnline = hasPort ? (pingRes.online && portStatus && portStatus.open) : pingRes.online;
        const latencyMs = hasPort && portStatus && portStatus.open ? portStatus.latencyMs : pingRes.latencyMs;

        if (isOnline) {
          await query(`UPDATE equipments SET last_seen_at = NOW(), fail_count = 0 WHERE id = $1`, [eqId]).catch(() => {});
        }
        if (lastEquipmentsPingCache && lastEquipmentsPingCache.results && lastEquipmentsPingCache.results[eqId]) {
          lastEquipmentsPingCache.results[eqId].online = isOnline;
          lastEquipmentsPingCache.results[eqId].alive = isOnline;
          lastEquipmentsPingCache.results[eqId].latencyMs = latencyMs;
          if (portStatus) {
            lastEquipmentsPingCache.results[eqId].portOpen = portStatus.open;
            lastEquipmentsPingCache.results[eqId].portLatencyMs = portStatus.latencyMs;
          }
        }
        return json(res, 200, {
          id: Number(eq.id),
          name: eq.name,
          ip: cleanIp,
          online: isOnline,
          alive: isOnline,
          latencyMs,
          portOpen: portStatus ? portStatus.open : null,
          portLatencyMs: portStatus ? portStatus.latencyMs : null,
          checkedAt: nowISO(),
        });
      } catch (e) {
        log(` GET /equipments/${eqId}/ping erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao testar ping individual." });
      }
    }

    const eqQrMatch = pathname.match(/^\/equipments\/(\d+)\/qrcode$/);
    if (eqQrMatch && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      const eqId = parseInt(eqQrMatch[1], 10);
      try {
        const { rows } = await query(
          `SELECT id, name, sector, type, ip, anydesk, notes FROM equipments WHERE id = $1`,
          [eqId]
        );
        if (!rows.length) return json(res, 404, { error: "Equipamento não encontrado." });
        const eq = rows[0];

        const baseUrl = getQrBaseUrl(req);
        const params = new URLSearchParams();
        if (eq.sector) params.set("setor", eq.sector);
        if (eq.name) params.set("eq", eq.name);
        if (eq.ip) params.set("ip", eq.ip);
        params.set("eq_id", String(eq.id));

        const targetUrl = `${baseUrl}/solicitar.html?${params.toString()}`;
        const qrDataUrl = await QRCode.toDataURL(targetUrl, {
          errorCorrectionLevel: "M",
          margin: 2,
          width: 320,
          color: {
            dark: "#0b1928",
            light: "#ffffff",
          },
        });

        return json(res, 200, {
          ok: true,
          equipment: eq,
          targetUrl,
          qrDataUrl,
        });
      } catch (e) {
        log(` GET /equipments/${eqId}/qrcode erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao gerar QR Code do equipamento." });
      }
    }

    // - /equipments/batch-print & /equipments/qr-batch - Página de Impressão de Etiquetas em Folha A4 -
    if ((pathname === "/equipments/batch-print" || pathname === "/equipments/qr-batch") && method === "GET") {
      if (!requireAnyRole(session, res, ["admin", "tech"])) return;
      try {
        const sectorParam = (url.searchParams.get("sector") || "all").trim();
        let querySql = `SELECT id, name, sector, type, ip, anydesk, notes FROM equipments`;
        let queryParams = [];
        if (sectorParam && sectorParam !== "all") {
          querySql += ` WHERE sector = $1`;
          queryParams.push(sectorParam);
        }
        querySql += ` ORDER BY sector ASC, name ASC`;

        const { rows } = await query(querySql, queryParams);
        const baseUrl = getQrBaseUrl(req);

        const equipmentsWithQr = await Promise.all(
          rows.map(async eq => {
            const params = new URLSearchParams();
            if (eq.sector) params.set("setor", eq.sector);
            if (eq.name) params.set("eq", eq.name);
            if (eq.ip) params.set("ip", eq.ip);
            params.set("eq_id", String(eq.id));
            const targetUrl = `${baseUrl}/solicitar.html?${params.toString()}`;
            const qrDataUrl = await QRCode.toDataURL(targetUrl, {
              errorCorrectionLevel: "M",
              margin: 1,
              width: 180,
              color: { dark: "#0b1928", light: "#ffffff" },
            });
            return { ...eq, targetUrl, qrDataUrl };
          })
        );

        const allSectorsRes = await query(
          `SELECT DISTINCT sector FROM equipments WHERE sector IS NOT NULL AND TRIM(sector) <> '' ORDER BY sector ASC`
        );
        const distinctSectors = allSectorsRes.rows.map(r => r.sector);

        const html = renderBatchLabelsHtml({
          equipments: equipmentsWithQr,
          distinctSectors,
          selectedSector: sectorParam,
        });

        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...SECURITY_HEADERS,
        });
        return res.end(html);
      } catch (e) {
        log(` GET /equipments/batch-print erro: ${e.message}`);
        return json(res, 500, { error: "Erro ao gerar folha de etiquetas: " + e.message });
      }
    }

    // ROTAS /tasks
    if (pathname.startsWith("/tasks")) {
      if (!requireAuth(session, res)) return;

      // GET /tasks
      if (pathname === "/tasks" && method === "GET") {
        try {
          return json(res, 200, await dbListActiveTasks());
        } catch (e) {
          log(` GET /tasks erro: ${e.message}`);
          return json(res, 500, { error: "Erro ao listar chamados." });
        }
      }

      // GET /tasks/deleted
      if (pathname === "/tasks/deleted" && method === "GET") {
        if (!requireRole(session, res, "admin")) return;
        try {
          return json(res, 200, await dbListDeletedTasks());
        } catch (e) {
          log(` GET /tasks/deleted erro: ${e.message}`);
          return json(res, 500, { error: "Erro ao listar chamados excluídos." });
        }
      }

      // POST /tasks
      if (pathname === "/tasks" && method === "POST") {
        try {
          const body = await parseBody(req);
          const { title, description, category, priority, requester, sector } = body;
          if (!title || !String(title).trim()) {
            return json(res, 400, { error: "O título é obrigatório." });
          }
          const cleanTitle = String(title).trim().slice(0, 200);
          const task = await dbInsertTask({
            title: cleanTitle,
            description: String(description || "").trim(),
            category: normalizeCategory(category),
            priority: normalizePriority(priority),
            requester: requester ? String(requester).trim().slice(0, 120) : null,
            sector: sector ? normalizeSector(sector) : null,
            username: session.username,
          });
          log(` Criado #${task.id} por ${session.username}`);
          broadcastTaskUpdate("task_created", { id: task.id });
          notifyNewTicket(task).catch(err => log(` Alerta Telegram (#${task.id}): ${err.message}`));
          return json(res, 201, task);
        } catch (e) {
          log(` POST /tasks erro: ${e.message}`);
          return json(res, 500, { error: "Erro interno ao criar chamado." });
        }
      }

      // PUT /tasks/:id/edit
      const editMatch = pathname.match(/^\/tasks\/(\d+)\/edit$/);
      if (editMatch && method === "PUT") {
        const id = parseInt(editMatch[1], 10);
        try {
          const { rows: taskRows } = await query(
            `SELECT created_by FROM tasks WHERE id = $1 AND status != 'deleted' LIMIT 1`,
            [id]
          );
          if (!taskRows.length) return json(res, 404, { error: "Chamado não encontrado." });
          if (!requireAnyRole(session, res, ["admin", "tech"])) return;

          const body = await parseBody(req);
          const changes = {};
          if (body.title !== undefined) {
            const cleanTitle = String(body.title).trim().slice(0, 200);
            if (!cleanTitle) return json(res, 400, { error: "O título não pode ficar vazio." });
            changes.title = cleanTitle;
          }
          if (body.description !== undefined) {
            changes.description = String(body.description || "").trim();
          }
          if (body.category !== undefined) {
            changes.category = normalizeCategory(body.category);
          }
          if (body.priority !== undefined) {
            changes.priority = normalizePriority(body.priority);
          }
          if (body.requester !== undefined) {
            changes.requester = String(body.requester || "").trim().slice(0, 120) || null;
          }
          if (body.sector !== undefined) {
            changes.sector = body.sector ? normalizeSector(body.sector) : null;
          }

          const t = await dbUpdateTaskEdit({ id, username: session.username, changes });
          if (!t) return json(res, 404, { error: "Chamado não encontrado." });
          log(` Editado #${id} por ${session.username}`);
          broadcastTaskUpdate("task_edited", { id });
          return json(res, 200, t);
        } catch (e) {
          log(` PUT /tasks/${id}/edit erro: ${e.message}`);
          return json(res, 400, { error: e.message });
        }
      }

      // POST /tasks/:id/note - adicionar/atualizar observação de andamento
      const noteMatch = pathname.match(/^\/tasks\/(\d+)\/note$/);
      if (noteMatch && method === "POST") {
        const id = parseInt(noteMatch[1], 10);
        try {
          const body = await parseBody(req);
          const cleanNote = String(body.note || "").trim().slice(0, 600) || null;
          const now = nowISO();

          const { rows } = await query(
            `UPDATE tasks
                SET status_note = $1,
                    updated_at  = $2,
                    updated_by  = $3
              WHERE id = $4 AND status != 'deleted'
              RETURNING id, status_note AS "statusNote"`,
            [cleanNote, now, session.username, id]
          );
          if (!rows.length) return json(res, 404, { error: "Chamado não encontrado." });

          const histText = cleanNote
            ? `Observação de andamento: ${cleanNote}`
            : "Removeu a observação de andamento.";
          await query(
            `INSERT INTO task_history (task_id, at, by_username, action, text)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, now, session.username, "edit", histText]
          );

          log(` Nota no chamado #${id} por ${session.username}`);
          broadcastTaskUpdate("task_noted", { id });
          return json(res, 200, { ok: true, id, statusNote: cleanNote });
        } catch (e) {
          log(` POST /tasks/${id}/note erro: ${e.message}`);
          return json(res, 400, { error: e.message });
        }
      }

      // POST /tasks/:id/claim - Técnico assume o chamado no painel (notifica o solicitante via WhatsApp)
      const claimMatch = pathname.match(/^\/tasks\/(\d+)\/claim$/);
      if (claimMatch && method === "POST") {
        if (!requireAnyRole(session, res, ["admin", "tech"])) return;
        const id = parseInt(claimMatch[1], 10);
        try {
          const { rows } = await query(
            `SELECT id, title, requester, sector, status, requester_phone AS "requesterPhone"
               FROM tasks WHERE id = $1 AND status != 'deleted' LIMIT 1`,
            [id]
          );
          if (!rows.length) return json(res, 404, { error: "Chamado não encontrado." });
          const task = rows[0];
          const techName = session.username;
          const now = nowISO();

          await query(
            `UPDATE tasks
                SET updated_at = $1,
                    updated_by = $2
              WHERE id = $3 AND status != 'deleted'`,
            [now, techName, id]
          );

          await query(
            `INSERT INTO task_history (task_id, at, by_username, action, text)
             VALUES ($1, $2, $3, 'assign', $4)`,
            [id, now, techName, `Técnico ${techName} assumiu o atendimento via Painel.`]
          );

          broadcastTaskUpdate("task_updated", { id, reason: "panel_claim", assignedTo: techName });

          notifyRequesterAssigned(task, techName).catch(err =>
            log(` Falha ao notificar solicitante via WhatsApp (#${id}): ${err.message}`)
          );

          log(` Chamado #${id} assumido por ${techName} (notificando solicitante via WhatsApp)`);
          return json(res, 200, { ok: true, taskId: id, assignedTo: techName });
        } catch (e) {
          log(` POST /tasks/${id}/claim erro: ${e.message}`);
          return json(res, 400, { error: e.message });
        }
      }

      // PUT /tasks/:id (done/reopen)
      const putMatch = pathname.match(/^\/tasks\/(\d+)$/);
      if (putMatch && method === "PUT") {
        const id = parseInt(putMatch[1], 10);
        try {
          const body = await parseBody(req);
          const t = await dbUpdateTaskDone({ id, username: session.username, body });
          if (!t) return json(res, 404, { error: "Chamado não encontrado." });
          broadcastTaskUpdate("task_status", { id, done: t.done });
          return json(res, 200, t);
        } catch (e) {
          log(` PUT /tasks/${id} erro: ${e.message}`);
          return json(res, 400, { error: e.message });
        }
      }

      // DELETE /tasks/:id
      const delMatch = pathname.match(/^\/tasks\/(\d+)$/);
      if (delMatch && method === "DELETE") {
        const id = parseInt(delMatch[1], 10);
        try {
          const { rows: taskRows } = await query(
            `SELECT created_by FROM tasks WHERE id = $1 AND status != 'deleted' LIMIT 1`,
            [id]
          );
          if (!taskRows.length) return json(res, 404, { error: "Chamado não encontrado." });
          if (!requireOwnerOrAdmin(session, res, taskRows[0].created_by)) return;

          const body = await parseBody(req);
          const reason = String(body.reason || "").trim();
          if (!reason) return json(res, 400, { error: "O motivo da exclusão é obrigatório." });

          const t = await dbDeleteTask({ id, username: session.username, reason });
          if (!t) return json(res, 404, { error: "Chamado não encontrado." });
          log(` Excluído #${id} por ${session.username}`);
          broadcastTaskUpdate("task_deleted", { id });
          return json(res, 200, { message: "Chamado excluído.", task: t });
        } catch (e) {
          log(` DELETE /tasks/${id} erro: ${e.message}`);
          return json(res, 400, { error: e.message });
        }
      }

      // POST /tasks/:id/restore
      const restoreMatch = pathname.match(/^\/tasks\/(\d+)\/restore$/);
      if (restoreMatch && method === "POST") {
        if (!requireRole(session, res, "admin")) return;
        const id = parseInt(restoreMatch[1], 10);
        try {
          const t = await dbRestoreTask({ id, username: session.username });
          if (!t) return json(res, 404, { error: "Chamado excluído não encontrado." });
          log(` Restaurado #${id} por ${session.username}`);
          broadcastTaskUpdate("task_restored", { id });
          return json(res, 200, t);
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }
    }

    // ROTAS /users - admin only
    if (pathname.startsWith("/users")) {
      if (!requireRole(session, res, "admin")) return;

      if (pathname === "/users" && method === "GET") {
        try {
          const { rows } = await query(
            `SELECT id, username, role, active, created_at AS "createdAt"
               FROM users
              ORDER BY lower(username)`
          );
          return json(res, 200, rows);
        } catch (e) {
          return json(res, 500, { error: "Erro ao listar usuários." });
        }
      }

      if (pathname === "/users" && method === "POST") {
        try {
          const body = await parseBody(req);
          const username = normalizeUsername(body.username || "");
          const password = String(body.password || "").trim();
          const role = String(body.role || "tech").trim();

          if (!username) return json(res, 400, { error: "Nome de usuário é obrigatório." });
          if (password.length < 4) {
            return json(res, 400, { error: "A senha deve ter ao menos 4 caracteres." });
          }
          if (!["tech", "admin"].includes(role)) {
            return json(res, 400, { error: "Permissão (role) inválida." });
          }

          const { rows: existing } = await query(
            `SELECT id FROM users WHERE lower(username) = $1 LIMIT 1`,
            [username.toLowerCase()]
          );
          if (existing.length) {
            return json(res, 409, { error: `Usuário "${username}" já existe.` });
          }

          const passwordHash = hashPassword(password);
          const { rows } = await query(
            `INSERT INTO users (username, password_hash, role, active)
             VALUES ($1, $2, $3, TRUE)
             RETURNING id, username, role, active, created_at AS "createdAt"`,
            [username, passwordHash, role]
          );
          log(` Usuário criado: "${username}" (${role}) por ${session.username}`);
          return json(res, 201, rows[0]);
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }

      const userEditMatch = pathname.match(/^\/users\/(\d+)$/);
      if (userEditMatch && method === "PUT") {
        const uid = parseInt(userEditMatch[1], 10);
        try {
          const body = await parseBody(req);
          const { rows: found } = await query(
            `SELECT id, username, role, active FROM users WHERE id = $1 LIMIT 1`,
            [uid]
          );
          if (!found.length) return json(res, 404, { error: "Usuário não encontrado." });

          const isSelf = Number(found[0].id) === Number(session.userId);
          if (isSelf && body.active === false) {
            return json(res, 400, { error: "Você não pode desativar seu próprio usuário." });
          }
          if (isSelf && body.role !== undefined && body.role !== "admin") {
            return json(res, 400, { error: "Você não pode remover sua própria permissão de admin." });
          }

          const fields = [];
          const params = [];
          let idx = 1;

          if (body.username !== undefined) {
            const n = normalizeUsername(body.username);
            if (!n) return json(res, 400, { error: "Nome de usuário inválido." });
            const { rows: dup } = await query(
              `SELECT id FROM users WHERE lower(username) = $1 AND id <> $2 LIMIT 1`,
              [n.toLowerCase(), uid]
            );
            if (dup.length) return json(res, 409, { error: `O nome "${n}" já está em uso.` });
            fields.push(`username = $${idx++}`);
            params.push(n);
          }
          if (body.password !== undefined && body.password !== "") {
            if (String(body.password).length < 4) {
              return json(res, 400, { error: "A senha deve ter ao menos 4 caracteres." });
            }
            fields.push(`password_hash = $${idx++}`);
            params.push(hashPassword(String(body.password)));
          }
          if (body.role !== undefined) {
            if (!["tech", "admin"].includes(body.role)) {
              return json(res, 400, { error: "Permissão (role) inválida." });
            }
            fields.push(`role = $${idx++}`);
            params.push(body.role);
          }
          if (body.active !== undefined) {
            fields.push(`active = $${idx++}`);
            params.push(!!body.active);
          }

          if (!fields.length) {
            return json(res, 400, { error: "Nenhum campo para atualizar." });
          }

          params.push(uid);
          const { rows } = await query(
            `UPDATE users
                SET ${fields.join(", ")}
              WHERE id = $${idx}
              RETURNING id, username, role, active, created_at AS "createdAt"`,
            params
          );

          // Se o usuário foi desativado, encerra todas as sessões ativas dele
          if (body.active === false) {
            await query(`DELETE FROM sessions WHERE user_id = $1`, [uid]).catch(() => {});
          }

          log(` Usuário #${uid} (${rows[0].username}) atualizado por ${session.username}`);
          return json(res, 200, rows[0]);
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }

      const userDelMatch = pathname.match(/^\/users\/(\d+)$/);
      if (userDelMatch && method === "DELETE") {
        const uid = parseInt(userDelMatch[1], 10);
        try {
          const { rows: found } = await query(
            `SELECT id, username FROM users WHERE id = $1 LIMIT 1`,
            [uid]
          );
          if (!found.length) return json(res, 404, { error: "Usuário não encontrado." });
          if (
            Number(found[0].id) === Number(session.userId) ||
            found[0].username.toLowerCase() === session.username.toLowerCase()
          ) {
            return json(res, 400, { error: "Você não pode excluir seu próprio usuário." });
          }
          await query(`DELETE FROM users WHERE id = $1`, [uid]);
          log(` Usuário #${uid} (${found[0].username}) removido por ${session.username}`);
          return json(res, 200, { ok: true });
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }
    }

    // ARQUIVOS ESTÁTICOS
    if (pathname === "/" || pathname === "/index.html") {
      if (!session) return redirect(res, "/login.html");
      const file = resolveStatic("index.html");
      if (!file) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("index.html não encontrado");
      }
      return serveStatic(res, file, NO_CACHE_HEADERS, req);
    }

    if (pathname === "/noc" || pathname === "/noc.html") {
      if (!session) return redirect(res, "/login.html");
      if (session.role !== "admin") return redirect(res, "/?noc_denied=1");
      const file = resolveStatic("noc.html");
      if (!file) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("noc.html não encontrado");
      }
      return serveStatic(res, file, NO_CACHE_HEADERS, req);
    }

    if (pathname === "/login.html") {
      if (session) return redirect(res, "/");
      const file = resolveStatic("login.html");
      if (!file) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("login.html não encontrado");
      }
      return serveStatic(res, file, NO_CACHE_HEADERS, req);
    }

    const rel = pathname.replace(/^\/+/, "");
    const file = resolveStatic(rel);
    if (file) return serveStatic(res, file, {}, req);

    if (session) return redirect(res, "/");
    return redirect(res, "/login.html");
  } catch (err) {
    log(` Erro não tratado no handler: ${err.message}\n${err.stack}`);
    try {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Erro interno do servidor." }));
      }
    } catch (_) {
      /* socket já fechado */
    }
  }
});

// BOOT E GRACEFUL SHUTDOWN
ensureDbColumns().finally(() => {
  server.listen(PORT, HOST, () => {
    log(`[INFO] Servidor TI.CSL em http://${HOST}:${PORT}`);
    log(`[INFO] Portal do Solicitante em http://localhost:${PORT}/solicitar`);
    if (!BI_API_KEY) {
      log(`[WARN] BI_API_KEY não definida no .env — rotas /bi/* estarão desabilitadas`);
    } else {
      log(`[INFO] Rotas BI ativas em /bi/* (chave configurada)`);
    }
    try {
      startCron({
        onAutoCloseDay: async () => {
          const result = await dbCloseDay("sistema-auto-20h");
          if (result && result.closure) {
            await logAudit(null, {
              category: "OPERATIONS",
              action: "AUTO_CLOSE_DAY",
              targetId: String(result.closure.id),
              details: `Fechamento automático das 20:00 concluído com ${result.taskCount} chamado(s) arquivado(s).`,
              status: "SUCCESS",
            });
            broadcastTaskUpdate("day_closed", { closureId: result.closure.id, auto: true });
          }
          return result;
        },
        onDbMaintenance: async () => {
          return await runDatabaseMaintenance("sistema-auto-03h30");
        },
      });
    } catch (err) {
      log(`[WARN] Falha ao iniciar agendador cron: ${err.message}`);
    }
    try {
      startNocWatchdogDaemon();
    } catch (err) {
      log(`[WARN] Falha ao iniciar Watchdog 24/7 do NOC: ${err.message}`);
    }
    registerEvolutionWebhook(`http://127.0.0.1:${PORT}/public/evolution-webhook`)
      .then(r => {
        if (r && r.ok) log(`📲 Webhook Evolution API registrado com sucesso em http://127.0.0.1:${PORT}/public/evolution-webhook`);
      })
      .catch(() => {});
  });
});

function shutdown(signal) {
  log(`[STOP] Recebido ${signal}. Encerrando servidor...`);
  server.close(() => {
    pool.end().catch(() => {}).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", err => {
  log(`[WARN] Promessa rejeitada não tratada: ${err && err.message ? err.message : err}`);
});


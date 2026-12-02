"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
require("dotenv").config({ quiet: true });

function log(msg) {
  const t = new Date().toLocaleTimeString("pt-BR", {
    hour12: false,
    timeZone: "America/Sao_Paulo",
  });
  console.log(`[${t}] ${msg}`);
}

/**
 * Configuração da Evolution API (com fallback automático para o container local padrão da TI.CSL)
 */
function getEvolutionConfig() {
  const url = (process.env.EVOLUTION_API_URL || "http://127.0.0.1:8080").trim().replace(/\/+$/, "");
  const apiKey = (process.env.EVOLUTION_API_KEY || "").trim();
  const instance = (process.env.EVOLUTION_INSTANCE || "csl-ti").trim();
  const recipient = (process.env.EVOLUTION_RECIPIENT || process.env.WHATSAPP_NUMBER || "").trim();

  return {
    url,
    apiKey,
    instance,
    recipient,
    enabled: Boolean(url && apiKey),
    hasRecipient: Boolean(recipient),
    hasCredentials: Boolean(url && apiKey),
  };
}

/**
 * Persiste configurações do WhatsApp em memória (process.env) e no arquivo .env em disco
 */
function saveWhatsAppConfigToEnv({ url, apiKey, instance, recipient } = {}) {
  if (url !== undefined && String(url).trim()) {
    process.env.EVOLUTION_API_URL = String(url).trim().replace(/\/+$/, "");
  }
  if (apiKey !== undefined && String(apiKey).trim()) {
    process.env.EVOLUTION_API_KEY = String(apiKey).trim();
  }
  if (instance !== undefined && String(instance).trim()) {
    process.env.EVOLUTION_INSTANCE = String(instance).trim();
  }
  if (recipient !== undefined) {
    process.env.EVOLUTION_RECIPIENT = String(recipient).trim();
  }

  try {
    const envPath = path.join(__dirname, ".env");
    let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    const updates = {
      EVOLUTION_API_URL: process.env.EVOLUTION_API_URL || "http://127.0.0.1:8080",
      EVOLUTION_API_KEY: process.env.EVOLUTION_API_KEY || "",
      EVOLUTION_INSTANCE: process.env.EVOLUTION_INSTANCE || "csl-ti",
      EVOLUTION_RECIPIENT: process.env.EVOLUTION_RECIPIENT || "",
    };

    for (const [key, val] of Object.entries(updates)) {
      const regex = new RegExp(`^${key}=.*$`, "m");
      if (regex.test(content)) {
        content = content.replace(regex, `${key}=${val}`);
      } else {
        content = content.replace(/\s*$/, "") + `\n${key}=${val}\n`;
      }
    }
    fs.writeFileSync(envPath, content, "utf8");
  } catch (err) {
    log(`[WARN] Aviso ao persistir .env do WhatsApp: ${err.message}`);
  }

  return getWhatsAppConfig();
}

/**
 * Normaliza qualquer formato de telefone brasileiro para o padrão internacional do WhatsApp (E.164)
 * Ex.: (21) 97734-9242 -> 5521977349242
 * Ex.: 21977349242     -> 5521977349242
 * Ex.: 977349242       -> 5521977349242 (adiciona DDD 21 padrão Casa São Luiz)
 * Ex.: 5521977349242   -> 5521977349242
 */
function normalizeWhatsAppNumber(raw) {
  if (!raw) return "";
  let clean = String(raw).trim();
  if (clean.includes("@")) return clean;
  clean = clean.replace(/\D/g, "");
  if (!clean) return "";

  // Remove zeros à esquerda (ex: 021977349242 -> 21977349242)
  clean = clean.replace(/^0+/, "");

  // Se tem 8 ou 9 dígitos (ex: 977349242), adiciona DDI 55 e DDD 21 (padrão Casa São Luiz - RJ)
  if (clean.length === 8 || clean.length === 9) {
    clean = "5521" + clean;
  }
  // Se tem 10 ou 11 dígitos (ex: 21977349242), adiciona DDI 55
  else if (clean.length === 10 || clean.length === 11) {
    clean = "55" + clean;
  }

  return clean;
}

/**
 * Detecta a configuração ativa do canal de alertas
 * Prioridade: 1. Evolution API -> 2. CallMeBot -> 3. Telegram (legado)
 */
function getAlertsProviderConfig() {
  const evo = getEvolutionConfig();
  if (evo.enabled || evo.hasCredentials) {
    return {
      provider: "evolution",
      enabled: evo.enabled,
      instance: evo.instance,
      recipient: evo.recipient,
      url: evo.url,
      apiKey: evo.apiKey,
    };
  }

  // Provedor 2: CallMeBot
  const cmbPhone = (process.env.WHATSAPP_PHONE || "").replace(/\D/g, "");
  const cmbApiKey = (process.env.WHATSAPP_APIKEY || "").trim();
  if (cmbPhone && cmbApiKey) {
    return {
      provider: "callmebot",
      phone: cmbPhone,
      apiKey: cmbApiKey,
      enabled: true,
    };
  }

  // Provedor 3: Telegram (legado)
  const tgToken = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const tgChat = (process.env.TELEGRAM_CHAT_ID || "").trim();
  if (tgToken && tgChat) {
    return {
      provider: "telegram",
      token: tgToken,
      chatId: tgChat,
      enabled: true,
    };
  }

  return { provider: "none", enabled: false };
}

/**
 * Retorna status resumido do WhatsApp para a UI
 */
function getWhatsAppConfig() {
  const evo = getEvolutionConfig();
  if (evo.hasCredentials) {
    const list = evo.recipient.split(",").map(r => r.trim()).filter(Boolean);
    let dest = "Destinatário automático / selecione abaixo";
    if (list.length === 1) {
      const d = list[0];
      if (d.includes("@g.us")) dest = `Grupo WhatsApp (${d})`;
      else if (d.length > 8) dest = `${d.slice(0, 4)}***${d.slice(-4)}`;
      else dest = d;
    } else if (list.length > 1) {
      dest = `${list.length} números (${list.map(d => d.length > 6 ? `${d.slice(0, 4)}***${d.slice(-4)}` : d).join(", ")})`;
    }

    return {
      enabled: evo.enabled,
      hasRecipient: Boolean(list.length),
      recipient: evo.recipient,
      url: evo.url,
      provider: "evolution",
      destination: dest,
      instance: evo.instance,
    };
  }

  const data = getAlertsProviderConfig();
  let destination = null;
  if (data.provider === "callmebot" && data.phone) {
    destination = data.phone.length > 8 ? `${data.phone.slice(0, 4)}***${data.phone.slice(-4)}` : data.phone;
  } else if (data.provider === "telegram") {
    destination = "Telegram";
  }

  return {
    enabled: data.enabled,
    provider: data.provider,
    destination,
  };
}

/**
 * Busca grupos do WhatsApp e o número conectado na instância Evolution API
 */
function fetchEvolutionJson(cfg, urlPath, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    try {
      const fullUrl = new URL(`${cfg.url}${urlPath}`);
      const isHttps = fullUrl.protocol === "https:";
      const client = isHttps ? https : http;
      const req = client.request(
        {
          hostname: fullUrl.hostname,
          port: fullUrl.port || (isHttps ? 443 : 80),
          path: fullUrl.pathname + fullUrl.search,
          method: "GET",
          headers: { apikey: cfg.apiKey },
          timeout: timeoutMs,
        },
        res => {
          let data = "";
          res.on("data", c => (data += c));
          res.on("end", () => {
            try {
              resolve({ status: res.statusCode, body: JSON.parse(data) });
            } catch {
              resolve({ status: res.statusCode, raw: data });
            }
          });
        }
      );
      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Timeout ao consultar Evolution API"));
      });
      req.end();
    } catch (e) {
      reject(e);
    }
  });
}

async function fetchEvolutionGroups() {
  const cfg = getEvolutionConfig();
  if (!cfg.hasCredentials) return { groups: [], ownerNumber: null };

  let groups = [];
  let ownerNumber = null;

  try {
    const instRes = await fetchEvolutionJson(cfg, `/instance/fetchInstances`);
    if (instRes.status === 200 && Array.isArray(instRes.body)) {
      const found = instRes.body.find(
        i => (i.name || i.instance?.instanceName || "") === cfg.instance
      ) || instRes.body[0];
      const ownerJid = found?.ownerJid || found?.instance?.owner || "";
      if (ownerJid) {
        ownerNumber = String(ownerJid).replace(/@.*$/, "").replace(/\D/g, "");
      }
    }
  } catch {}

  try {
    const gRes = await fetchEvolutionJson(
      cfg,
      `/group/fetchAllGroups/${encodeURIComponent(cfg.instance)}?getParticipants=false`,
      10000
    );
    if (gRes.status >= 200 && gRes.status < 300 && Array.isArray(gRes.body)) {
      groups = gRes.body.map(g => ({
        id: g.id || g.jid || "",
        name: g.subject || g.name || g.pushName || "Grupo sem nome",
      })).filter(g => g.id);
    }
  } catch {}

  if (!groups.length) {
    try {
      const cRes = await fetchEvolutionJson(
        cfg,
        `/chat/findChats/${encodeURIComponent(cfg.instance)}`,
        8000
      );
      if (cRes.status >= 200 && cRes.status < 300 && Array.isArray(cRes.body)) {
        groups = cRes.body
          .filter(c => (c.id || c.jid || c.remoteJid || "").includes("@g.us"))
          .map(c => ({
            id: c.id || c.jid || c.remoteJid,
            name: c.name || c.subject || c.pushName || "Grupo WhatsApp",
          }));
      }
    } catch {}
  }

  return { groups, ownerNumber };
}

/**
 * Cria a instância na Evolution API se ainda não existir
 */
function createEvolutionInstance(cfg) {
  return new Promise(resolve => {
    try {
      const fullUrl = new URL(`${cfg.url}/instance/create`);
      const isHttps = fullUrl.protocol === "https:";
      const client = isHttps ? https : http;

      const payload = JSON.stringify({
        instanceName: cfg.instance,
        token: cfg.apiKey,
        qrcode: true,
        integration: "WHATSAPP-BAILEYS",
      });

      const req = client.request(
        {
          hostname: fullUrl.hostname,
          port: fullUrl.port || (isHttps ? 443 : 80),
          path: fullUrl.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            "apikey": cfg.apiKey,
          },
          timeout: 8000,
        },
        res => {
          let body = "";
          res.on("data", c => (body += c));
          res.on("end", () => {
            try {
              const data = JSON.parse(body);
              const qr = data.qrcode?.base64;
              resolve({
                enabled: true,
                connected: false,
                state: "created",
                qrCode: qr ? (qr.startsWith("data:") ? qr : `data:image/png;base64,${qr}`) : null,
                instance: cfg.instance,
              });
            } catch (e) {
              resolve({ enabled: true, connected: false, error: body });
            }
          });
        }
      );

      req.on("error", err => resolve({ enabled: true, connected: false, error: err.message }));
      req.on("timeout", () => { req.destroy(); resolve({ enabled: true, connected: false, error: "timeout" }); });
      req.write(payload);
      req.end();
    } catch (e) {
      resolve({ enabled: false, error: e.message });
    }
  });
}

/**
 * Pede QR Code de conexão para a instância na Evolution API
 */
function requestEvolutionQrCode(cfg) {
  return new Promise(resolve => {
    try {
      const fullUrl = new URL(`${cfg.url}/instance/connect/${encodeURIComponent(cfg.instance)}`);
      const isHttps = fullUrl.protocol === "https:";
      const client = isHttps ? https : http;

      const req = client.request(
        {
          hostname: fullUrl.hostname,
          port: fullUrl.port || (isHttps ? 443 : 80),
          path: fullUrl.pathname,
          method: "GET",
          headers: { apikey: cfg.apiKey },
          timeout: 6000,
        },
        res => {
          let body = "";
          res.on("data", c => (body += c));
          res.on("end", async () => {
            try {
              const data = JSON.parse(body);
              if (data.base64) {
                return resolve({
                  enabled: true,
                  connected: false,
                  state: "connecting",
                  qrCode: data.base64.startsWith("data:") ? data.base64 : `data:image/png;base64,${data.base64}`,
                  pairingCode: data.pairingCode || null,
                  instance: cfg.instance,
                });
              }

              if (res.statusCode === 404 || (data.message && data.message.includes("not found"))) {
                const created = await createEvolutionInstance(cfg);
                return resolve(created);
              }

              resolve({ enabled: true, connected: false, state: "close", message: data.message || body });
            } catch (e) {
              resolve({ enabled: true, connected: false, error: body });
            }
          });
        }
      );

      req.on("error", err => resolve({ enabled: true, connected: false, error: err.message }));
      req.on("timeout", () => { req.destroy(); resolve({ enabled: true, connected: false, error: "timeout" }); });
      req.end();
    } catch (e) {
      resolve({ enabled: false, error: e.message });
    }
  });
}

/**
 * Consulta o estado de conexão e gera QR Code se necessário
 */
function getEvolutionState() {
  return new Promise(resolve => {
    const cfg = getEvolutionConfig();
    if (!cfg.hasCredentials) {
      return resolve({ enabled: false, error: "not_configured" });
    }

    try {
      const fullUrl = new URL(`${cfg.url}/instance/connectionState/${encodeURIComponent(cfg.instance)}`);
      const isHttps = fullUrl.protocol === "https:";
      const client = isHttps ? https : http;

      const req = client.request(
        {
          hostname: fullUrl.hostname,
          port: fullUrl.port || (isHttps ? 443 : 80),
          path: fullUrl.pathname,
          method: "GET",
          headers: { apikey: cfg.apiKey },
          timeout: 5000,
        },
        res => {
          let body = "";
          res.on("data", c => (body += c));
          res.on("end", async () => {
            try {
              if (res.statusCode === 200) {
                const data = JSON.parse(body);
                const state = data.instance?.state || "close";
                if (state === "open") {
                  return resolve({
                    enabled: true,
                    connected: true,
                    state: "open",
                    instance: cfg.instance,
                    recipient: cfg.recipient,
                  });
                }
              }

              const qrResult = await requestEvolutionQrCode(cfg);
              resolve(qrResult);
            } catch (e) {
              resolve({ enabled: true, connected: false, error: e.message });
            }
          });
        }
      );

      req.on("error", err => resolve({ enabled: true, connected: false, error: err.message }));
      req.on("timeout", () => { req.destroy(); resolve({ enabled: true, connected: false, error: "timeout" }); });
      req.end();
    } catch (e) {
      resolve({ enabled: false, error: e.message });
    }
  });
}

/**
 * Envia mensagem pela Evolution API para um ou mais destinatários (separados por vírgula ou personalizado)
 */
async function sendEvolutionMessage(text, customRecipient = null) {
  const cfg = getEvolutionConfig();
  if (!cfg.hasCredentials) {
    return { ok: false, reason: "disabled" };
  }

  // Valida antecipadamente se o WhatsApp já foi pareado via QR Code
  try {
    const state = await getEvolutionState();
    if (!state.connected || state.state !== "open") {
      return {
        ok: false,
        error: "O WhatsApp ainda não foi conectado. Clique primeiro no botão '🔗 Conectar / QR Code' e escaneie o código com seu celular.",
      };
    }
  } catch {}

  let rawList = customRecipient
    ? [String(customRecipient).trim()]
    : cfg.recipient.split(",").map(r => r.trim()).filter(Boolean);

  // Se nenhum destinatário estiver configurado ainda no .env, tenta descobrir automaticamente o Grupo da TI ou o número conectado
  if (!rawList.length) {
    try {
      const discovered = await fetchEvolutionGroups();
      const tiGroup =
        discovered.groups.find(g => /\b(ti|csl|chamado|suporte|infra)\b/i.test(g.name)) ||
        discovered.groups[0];
      const autoDest = (tiGroup && tiGroup.id) || discovered.ownerNumber || "";
      if (autoDest) {
        saveWhatsAppConfigToEnv({ recipient: autoDest });
        rawList = [autoDest];
        log(`[WHATSAPP AUTO-CONFIG] Destinatário detectado e salvo automaticamente: ${autoDest}`);
      }
    } catch {}
  }

  if (!rawList.length) {
    return {
      ok: false,
      error: "Informe o número de WhatsApp ou selecione o Grupo da TI no campo 'Destinatário' logo abaixo e clique em Salvar.",
    };
  }

  const results = [];
  for (const rawRecipient of rawList) {
    const cleanNumber = normalizeWhatsAppNumber(rawRecipient);
    if (!cleanNumber) continue;

    const res = await new Promise(resolve => {
      try {
        const fullUrl = new URL(`${cfg.url}/message/sendText/${encodeURIComponent(cfg.instance)}`);
        const isHttps = fullUrl.protocol === "https:";
        const client = isHttps ? https : http;

        const payload = JSON.stringify({
          number: cleanNumber,
          text: text,
          textMessage: {
            text: text,
          },
        });

        const options = {
          hostname: fullUrl.hostname,
          port: fullUrl.port || (isHttps ? 443 : 80),
          path: fullUrl.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            "apikey": cfg.apiKey,
          },
          timeout: 20000,
        };

        const req = client.request(options, res => {
          let body = "";
          res.on("data", c => (body += c));
          res.on("end", () => {
            try {
              const data = JSON.parse(body);
              if (res.statusCode >= 200 && res.statusCode < 300) {
                log(`[INFO] WhatsApp Evolution API: mensagem enviada para ${cleanNumber}`);
                resolve({ ok: true, provider: "evolution", number: cleanNumber, result: data });
              } else {
                log(`[WARN] WhatsApp Evolution API erro HTTP ${res.statusCode}: ${data.message || body}`);
                resolve({ ok: false, number: cleanNumber, error: data.message || body });
              }
            } catch (e) {
              resolve({ ok: false, number: cleanNumber, error: body });
            }
          });
        });

        req.on("error", err => {
          log(`[WARN] WhatsApp Evolution API falha para ${cleanNumber}: ${err.message}`);
          resolve({ ok: false, number: cleanNumber, error: err.message });
        });

        req.on("timeout", () => {
          req.destroy();
          log(`[WARN] WhatsApp Evolution API timeout para ${cleanNumber}`);
          resolve({ ok: false, number: cleanNumber, error: "timeout" });
        });

        req.write(payload);
        req.end();
      } catch (e) {
        resolve({ ok: false, number: cleanNumber, error: e.message });
      }
    });

    results.push(res);
  }

  const anyOk = results.some(r => r.ok);
  if (anyOk) {
    return { ok: true, provider: "evolution", sent: results.filter(r => r.ok).length, results };
  } else {
    return results[0] || { ok: false, error: "Falha ao enviar mensagem." };
  }
}

/**
 * Envia mensagem CallMeBot (Fallback simples)
 */
function sendWhatsAppCallMeBot(phone, apiKey, text) {
  return new Promise(resolve => {
    const encodedText = encodeURIComponent(text);
    const path = `/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodedText}&apikey=${encodeURIComponent(apiKey)}`;

    const options = {
      hostname: "api.callmebot.com",
      port: 443,
      path,
      method: "GET",
      timeout: 10000,
      headers: { "User-Agent": "TI-CSL/1.0" },
    };

    const req = https.request(options, res => {
      let body = "";
      res.on("data", c => (body += c));
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          log(`[INFO] WhatsApp (CallMeBot): mensagem enviada para ${phone}`);
          resolve({ ok: true, provider: "callmebot", response: body });
        } else {
          resolve({ ok: false, error: `HTTP ${res.statusCode}: ${body}` });
        }
      });
    });

    req.on("error", err => resolve({ ok: false, error: err.message }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "timeout" }); });
    req.end();
  });
}

/**
 * Envia mensagem Telegram (Fallback)
 */
function sendTelegramMessage(textHtml, token, chatId) {
  return new Promise(resolve => {
    const payload = JSON.stringify({
      chat_id: chatId,
      text: textHtml,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });

    const options = {
      hostname: "api.telegram.org",
      port: 443,
      path: `/bot${token}/sendMessage`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      timeout: 8000,
    };

    const req = https.request(options, res => {
      let body = "";
      res.on("data", c => (body += c));
      res.on("end", () => {
        try {
          const data = JSON.parse(body);
          if (data.ok) resolve({ ok: true, result: data.result });
          else resolve({ ok: false, error: data.description });
        } catch (e) {
          resolve({ ok: false, error: e.message });
        }
      });
    });

    req.on("error", err => resolve({ ok: false, error: err.message }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "timeout" }); });
    req.write(payload);
    req.end();
  });
}

/**
 * Função unificada de envio de alertas
 */
async function sendAlertMessage(text) {
  const cfg = getAlertsProviderConfig();
  if (!cfg.enabled) {
    return { ok: false, reason: "disabled" };
  }

  if (cfg.provider === "evolution") {
    return sendEvolutionMessage(text);
  }

  if (cfg.provider === "callmebot") {
    return sendWhatsAppCallMeBot(cfg.phone, cfg.apiKey, text);
  }

  if (cfg.provider === "telegram") {
    const tgHtml = text
      .replace(/\*(.*?)\*/g, "<b>$1</b>")
      .replace(/_(.*?)_/g, "<i>$1</i>")
      .replace(/`(.*?)`/g, "<code>$1</code>");
    return sendTelegramMessage(tgHtml, cfg.token, cfg.chatId);
  }

  return { ok: false, reason: "disabled" };
}

/**
 * Notifica abertura de chamado
 */
async function notifyNewTicket(task) {
  const isUrgent = (task.priority || "").toLowerCase().includes("urgente");
  const icon = isUrgent ? "🚨" : "🔔";
  const prioLabel = isUrgent ? "*🚨 URGENTE*" : (task.priority || "Média");

  const lines = [
    `${icon} *NOVO CHAMADO TI.CSL #${task.id}*`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `📋 *Título:* ${task.title}`,
    `⚡ *Prioridade:* ${prioLabel}`,
    `🏢 *Setor:* ${task.sector || "Não informado"}`,
    task.requester ? `👤 *Solicitante:* ${task.requester}` : null,
    task.requesterIp ? `💻 *IP:* ${task.requesterIp}` : null,
    task.category ? `📂 *Categoria:* ${task.category}` : null,
    task.description ? `📝 *Detalhes:* _${task.description.slice(0, 250)}_\n` : null,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🕒 ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
  ].filter(Boolean);

  return sendAlertMessage(lines.join("\n"));
}

/**
 * Notifica equipamento Offline
 */
async function notifyEquipmentOffline(eq, latencyMs = null) {
  const depsText = eq.dependentsCount && eq.dependentsCount > 0
    ? `🌲 *Dependentes Afetados:* ${eq.dependentsCount} equipamento(s)${eq.dependentsList && eq.dependentsList.length ? ` (${eq.dependentsList.slice(0, 4).join(", ")}${eq.dependentsCount > 4 ? "..." : ""})` : ""}`
    : null;

  const lines = [
    `🚨 *ALERTA NOC — EQUIPAMENTO CRÍTICO OFFLINE!*`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🖥️ *Dispositivo:* ${eq.name}`,
    `🏢 *Setor:* ${eq.sector || "Outros"}`,
    `📦 *Tipo:* ${eq.type || "Equipamento"}`,
    eq.ip ? `🌐 *IP:* ${eq.ip}` : null,
    eq.port ? `🔌 *Porta Monitorada:* ${eq.port}` : null,
    eq.anydesk ? `💻 *AnyDesk:* ${eq.anydesk}` : null,
    depsText,
    `⚠️ *Status:* Sem resposta (falha confirmada)`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🕒 ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
  ].filter(Boolean);

  return sendAlertMessage(lines.join("\n"));
}

/**
 * Notifica equipamento restabelecido (Online)
 */
async function notifyEquipmentOnline(eq, latencyMs = null) {
  const lines = [
    `🟢 *RECUPERAÇÃO NOC — EQUIPAMENTO ONLINE*`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🖥️ *Dispositivo:* ${eq.name}`,
    `🏢 *Setor:* ${eq.sector || "Outros"}`,
    `📦 *Tipo:* ${eq.type || "Equipamento"}`,
    eq.ip ? `🌐 *IP:* ${eq.ip}` : null,
    latencyMs != null ? `⚡ *Latência:* ${latencyMs}ms` : null,
    `✅ *Status:* Restabelecido e respondendo normalmente`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🕒 ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
  ].filter(Boolean);

  return sendAlertMessage(lines.join("\n"));
}

/**
 * Notifica o solicitante quando um técnico de T.I. assumir seu chamado
 */
async function notifyRequesterAssigned(task, technician = null) {
  const rawPhone = (task.requesterPhone || task.requester_phone || "").trim();
  if (!rawPhone) return { ok: false, reason: "no_phone" };
  const targetPhone = normalizeWhatsAppNumber(rawPhone);
  if (!targetPhone) return { ok: false, reason: "invalid_phone" };

  const tech = technician || "Equipe de TI";
  const title = task.title || `Chamado #${task.id}`;
  const reqName = task.requester ? task.requester.split(" ")[0] : "Prezado(a)";

  const lines = [
    `Olá, *${reqName}*! 👋`,
    ``,
    `Seu chamado *#${task.id}* foi *ASSUMIDO* pela nossa equipe de T.I.! 🛠️`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `📋 *Problema:* ${title}`,
    `👤 *Técnico Responsável:* ${tech}`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `O técnico já está trabalhando na sua solicitação e em breve você será atendido(a).`,
  ];

  return sendEvolutionMessage(lines.join("\n"), targetPhone);
}

/**
 * Notifica o solicitante quando seu chamado for concluído (sem pesquisa de avaliação)
 */
async function notifyRequesterCompletion(task, resolutionText = null, technician = null) {
  const rawPhone = (task.requesterPhone || task.requester_phone || "").trim();
  if (!rawPhone) return { ok: false, reason: "no_phone" };
  const targetPhone = normalizeWhatsAppNumber(rawPhone);
  if (!targetPhone) return { ok: false, reason: "invalid_phone" };

  const tech = technician || task.completedBy || "Equipe de TI";
  const resolution = resolutionText || task.resolutionText || "Atendimento finalizado com sucesso.";
  const title = task.title || `Chamado #${task.id}`;
  const reqName = task.requester ? task.requester.split(" ")[0] : "Prezado(a)";

  const lines = [
    `Olá, *${reqName}*! 👋`,
    ``,
    `Seu chamado *#${task.id}* na *TI da Casa São Luiz* foi *CONCLUÍDO*! ✅`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `📋 *Problema:* ${title}`,
    `🛠️ *Técnico:* ${tech}`,
    `✅ *Resolução:* ${resolution}`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `Caso precise de algo mais, estamos à disposição! 🤝`,
  ];

  return sendEvolutionMessage(lines.join("\n"), targetPhone);
}

/**
 * Notifica técnicos sobre estouro ou alerta de SLA em chamado Urgente
 */
async function notifySlaBreach(task, minutesElapsed) {
  const lines = [
    `🚨 *ALERTA DE SLA — TI.CSL* 🚨`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `⚠️ O chamado *#${task.id}* com prioridade *URGENTE* está sem conclusão há *${minutesElapsed} minutos*!`,
    ``,
    `📋 *Título:* ${task.title}`,
    `🏢 *Setor:* ${task.sector || "Não informado"}`,
    `👤 *Solicitante:* ${task.requester || "Não informado"}`,
    task.requesterPhone || task.requester_phone ? `📞 *WhatsApp:* ${task.requesterPhone || task.requester_phone}` : null,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `👉 Digite *assumir ${task.id}* no WhatsApp para registrar que está em atendimento.`,
    `🕒 ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
  ].filter(Boolean);

  return sendAlertMessage(lines.join("\n"));
}

/**
 * Registra o Webhook da Evolution API para recepção de mensagens
 */
function registerEvolutionWebhook(webhookUrl = "http://127.0.0.1:1890/public/evolution-webhook") {
  return new Promise(resolve => {
    const cfg = getEvolutionConfig();
    if (!cfg.hasCredentials) return resolve({ ok: false, error: "not_configured" });
    try {
      const fullUrl = new URL(`${cfg.url}/webhook/set/${encodeURIComponent(cfg.instance)}`);
      const isHttps = fullUrl.protocol === "https:";
      const client = isHttps ? https : http;

      const payload = JSON.stringify({
        webhook: {
          enabled: true,
          url: webhookUrl,
          byEvents: false,
          base64: false,
          events: ["MESSAGES_UPSERT"],
        },
      });

      const req = client.request(
        {
          hostname: fullUrl.hostname,
          port: fullUrl.port || (isHttps ? 443 : 80),
          path: fullUrl.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            apikey: cfg.apiKey,
          },
          timeout: 8000,
        },
        res => {
          let body = "";
          res.on("data", c => (body += c));
          res.on("end", () => {
            try {
              const data = JSON.parse(body);
              resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, data });
            } catch {
              resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, body });
            }
          });
        }
      );
      req.on("error", err => resolve({ ok: false, error: err.message }));
      req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "timeout" }); });
      req.write(payload);
      req.end();
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

/**
 * Envia resposta rápida para um número ou grupo no WhatsApp
 */
async function sendWhatsAppReply(recipient, text) {
  return sendEvolutionMessage(text, recipient);
}

/**
 * Mensagem de teste de integração
 */
async function sendTestAlert(username = "Admin") {
  const lines = [
    `✅ *TESTE DE INTEGRAÇÃO — TI.CSL*`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `Canal de alertas do WhatsApp via Evolution API configurado e operando com sucesso!`,
    `Disparado por: *${username}*`,
    `🕒 ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
  ];
  return sendAlertMessage(lines.join("\n"));
}

/**
 * Alerta preventivo de uso de disco crítico no servidor Linux
 */
async function notifyDiskSpaceWarning(disk) {
  const lines = [
    `🚨 *ALERTA PREVENTIVO NOC — DISCO DO SERVIDOR CRÍTICO!*`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `💾 *Uso da Partição Principal (/):* ${disk.usedPercent}%`,
    `📊 *Capacidade:* ${disk.usedGb} GB usados de ${disk.totalGb} GB`,
    `⚠️ *Espaço Livre Restante:* Apenas ${disk.freeGb} GB disponíveis!`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `💡 *Ação recomendada no Ubuntu:* Limpar pacotes e logs antigos para evitar travamento do banco:`,
    `\`sudo apt autoremove -y && sudo journalctl --vacuum-time=3d\``,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🕒 ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
  ];
  return sendAlertMessage(lines.join("\n"));
}

/**
 * Alerta de falha no backup automático do banco de dados
 */
async function notifyBackupFailure(errorMsg) {
  const lines = [
    `🚨 *ALERTA NOC — FALHA NO BACKUP AUTOMÁTICO!*`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `💾 *Serviço:* Rotina de Backup do Banco de Dados TI.CSL`,
    `❌ *Erro:* ${errorMsg}`,
    `⚠️ *Impacto:* Risco de perda de dados históricos se o banco corromper.`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🕒 ${new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
  ];
  return sendAlertMessage(lines.join("\n"));
}

module.exports = {
  getWhatsAppConfig,
  getTelegramConfig: getWhatsAppConfig,
  getEvolutionState,
  getEvolutionConfig,
  fetchEvolutionGroups,
  saveWhatsAppConfigToEnv,
  normalizeWhatsAppNumber,
  registerEvolutionWebhook,
  sendWhatsAppMessage: sendAlertMessage,
  sendTelegramMessage: sendAlertMessage,
  sendEvolutionMessage,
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
};


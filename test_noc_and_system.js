"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const zlib = require("zlib");
const crypto = require("crypto");
const assert = require("assert");

const ROOT = __dirname;
const isLiveMode = process.argv.includes("--live");
const livePort = process.env.PORT || 1890;

console.log(`\n[test] Suite de integracao TI.CSL (${isLiveMode ? "live" : "mock-db"})\n`);

// Validacao estatica de DOM e sintaxe inline dos portais HTML
console.log("[suite 1/5] Validacao estatica de DOM e scripts HTML");
const htmlFiles = [
  "public/index.html",
  "public/noc.html",
  "public/solicitar.html",
  "public/login.html",
];

for (const rel of htmlFiles) {
  const fullPath = path.join(ROOT, rel);
  if (!fs.existsSync(fullPath)) {
    console.error(`[FAIL] Arquivo nao encontrado: ${rel}`);
    process.exit(1);
  }
  const content = fs.readFileSync(fullPath, "utf8");

  const scripts = [...content.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert(scripts.length > 0, `Nenhum script inline em ${rel}`);
  for (const s of scripts) {
    try {
      new Function(s[1]);
    } catch (e) {
      console.error(`[FAIL] Erro de sintaxe JS em ${rel}: ${e.message}`);
      process.exit(1);
    }
  }

  const idsInJs = [...content.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);
  const uniqueIds = [...new Set(idsInJs)];
  const missing = uniqueIds.filter(id => !content.includes(`id="${id}"`) && !content.includes(`id='${id}'`));

  assert.strictEqual(
    missing.length,
    0,
    `Elemento(s) ausente(s) no HTML de ${rel}: ${missing.join(", ")}`
  );
  console.log(`  [ok] ${rel.padEnd(22)} (${uniqueIds.length} referencias de ID verificadas)`);
}

// Testes de rotas HTTP e sessao
console.log("\n[suite 2/5] Autenticacao, saude do sistema e compressao HTTP");

function requestHttp(method, urlPath, body = null, headers = {}, targetPort = 18999) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: targetPort,
        path: urlPath,
        method,
        headers: {
          "Accept-Encoding": "gzip",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
          ...headers,
        },
      },
      res => {
        const chunks = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => {
          let buf = Buffer.concat(chunks);
          const isGzip = res.headers["content-encoding"] === "gzip";
          if (isGzip && buf.length > 0) {
            try { buf = zlib.gunzipSync(buf); } catch {}
          }
          const text = buf.toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json, isGzip });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  let cookie = "";
  let portToTest = livePort;

  if (!isLiveMode) {
    portToTest = 18999;
    // Configura Mock DB em memória para testes isolados
    const dbPath = path.join(ROOT, "db.js");
    const cronPath = path.join(ROOT, "cron.js");

    const salt = crypto.randomBytes(16).toString("hex");
    const passHash = `scrypt$${salt}$${crypto.scryptSync("admin123", salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex")}`;
    const techSalt = crypto.randomBytes(16).toString("hex");
    const techPassHash = `scrypt$${techSalt}$${crypto.scryptSync("tech123", techSalt, 64, { N: 16384, r: 8, p: 1 }).toString("hex")}`;

    const memDb = {
      users: [
        { id: 1, username: "admin", password_hash: passHash, role: "admin", active: true, created_at: new Date().toISOString() },
        { id: 2, username: "tecnico1", password_hash: techPassHash, role: "tech", active: true, created_at: new Date().toISOString() },
      ],
      sessions: [],
      tasks: [],
      history: [],
      equipments: [],
      closures: [],
      outages: [],
      auditLogs: [],
    };

    async function mockQuery(sql, params = []) {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.startsWith("ALTER TABLE") || s.startsWith("CREATE ")) return { rows: [], rowCount: 0 };
      if (s.startsWith("INSERT INTO audit_logs")) {
        const logEntry = {
          id: memDb.auditLogs.length + 1,
          created_at: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          user_id: params[0],
          userId: params[0],
          username: params[1],
          client_ip: params[2],
          clientIp: params[2],
          category: params[3],
          action: params[4],
          target_id: params[5],
          targetId: params[5],
          target_ip: params[6],
          targetIp: params[6],
          details: params[7],
          status: params[8] || "SUCCESS",
        };
        memDb.auditLogs.push(logEntry);
        return { rows: [logEntry], rowCount: 1 };
      }
      if (s.includes("COUNT(*) AS total FROM audit_logs")) {
        return { rows: [{ total: memDb.auditLogs.length }] };
      }
      if (s.includes("FROM audit_logs")) {
        return { rows: [...memDb.auditLogs].reverse() };
      }
      if (s.includes("DELETE FROM sessions WHERE expires_at < NOW()")) return { rows: [], rowCount: 0 };
      if (s.includes("FROM users WHERE lower(username) = $1")) {
        const u = memDb.users.find(x => x.username.toLowerCase() === String(params[0]).toLowerCase());
        return { rows: u ? [u] : [] };
      }
      if (s.startsWith("UPDATE users SET password_hash = $1 WHERE id = $2")) {
        const u = memDb.users.find(x => Number(x.id) === Number(params[1]));
        if (u) u.password_hash = params[0];
        return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
      }
      if (s.startsWith("INSERT INTO task_history")) {
        const isHardcodedAssign = s.includes("'assign'");
        const h = {
          id: memDb.history.length + 1,
          taskId: params[0],
          task_id: params[0],
          at: params[1],
          by: params[2],
          by_username: params[2],
          action: isHardcodedAssign ? "assign" : params[3],
          text: isHardcodedAssign ? params[3] : params[4],
        };
        memDb.history.push(h);
        return { rows: [h], rowCount: 1 };
      }
      if (s.includes("FROM task_history WHERE task_id = ANY")) {
        const ids = Array.isArray(params[0]) ? params[0].map(Number) : [];
        const rows = memDb.history
          .filter(h => ids.includes(Number(h.taskId)))
          .map(h => ({
            taskId: h.taskId,
            at: h.at,
            by: h.by,
            action: h.action,
            text: h.text,
          }));
        return { rows };
      }
      if (s.startsWith("INSERT INTO sessions")) {
        memDb.sessions.push({ token: params[0], user_id: params[1], expires_at: params[2] });
        return { rows: [], rowCount: 1 };
      }
      if (s.includes("FROM sessions s JOIN users u")) {
        const sess = memDb.sessions.find(x => x.token === params[0]);
        if (!sess) return { rows: [] };
        const u = memDb.users.find(x => x.id === sess.user_id);
        return {
          rows: [{
            token: sess.token,
            expires_at: sess.expires_at,
            user_id: u.id,
            username: u.username,
            role: u.role,
            active: u.active,
          }],
        };
      }
      if (s.startsWith("INSERT INTO tasks")) {
        const id = memDb.tasks.length + 1;
        const row = {
          id,
          title: params[0],
          description: params[1],
          category: params[2],
          priority: params[3],
          requester: params[4],
          sector: params[5],
          status: "open",
          requester_phone: params[9] || null,
          created_at: params[10],
          created_by: params[11],
        };
        memDb.tasks.push(row);
        return { rows: [row] };
      }
      if (s.includes("FROM tasks WHERE id = $1 AND status != 'deleted'")) {
        const t = memDb.tasks.find(x => x.id === Number(params[0]));
        if (!t) return { rows: [] };
        return { rows: [t] };
      }
      if (s.includes("FROM tasks t WHERE t.status IN ('open', 'done')")) {
        const rows = memDb.tasks.map(t => ({
          id: t.id,
          title: t.title,
          description: t.description,
          category: t.category,
          priority: t.priority,
          requester: t.requester,
          sector: t.sector,
          done: t.status === "done",
          createdAt: t.created_at,
          createdBy: t.created_by,
          updatedAt: t.updated_at,
          updatedBy: t.updated_by,
          completedAt: t.completed_at,
          completedBy: t.completed_by,
          resolutionText: t.resolution_text,
          resolutionImage: t.resolution_image,
          requesterPhone: t.requester_phone,
          csatRating: t.csat_rating,
          csatComment: t.csat_comment,
        }));
        return { rows };
      }
      if (s.startsWith("UPDATE tasks SET ") && !s.startsWith("UPDATE tasks SET status = $1") && !s.includes("csat_rating") && !s.includes("updated_at = NOW()")) {
        const targetId = Number(params[params.length - 1]);
        const t = memDb.tasks.find(x => x.id === targetId);
        if (!t) return { rows: [] };
        if (s.includes("priority =")) {
          for (const p of params) {
            if (["Baixa", "Média", "Alta", "Urgente"].includes(p)) t.priority = p;
          }
        }
        if (s.includes("title =")) t.title = params[0];
        t.updated_by = params[params.length - 2];
        return {
          rows: [{
            id: t.id,
            title: t.title,
            description: t.description,
            category: t.category,
            priority: t.priority,
            requester: t.requester,
            sector: t.sector,
            status: t.status,
            createdAt: t.created_at,
            createdBy: t.created_by,
            updatedAt: new Date().toISOString(),
            updatedBy: t.updated_by,
          }],
        };
      }
      if (s.startsWith("UPDATE tasks SET status = $1")) {
        const targetId = Number(params[params.length - 1]);
        const t = memDb.tasks.find(x => x.id === targetId) || memDb.tasks[0];
        t.status = params[0];
        t.updated_at = params[1];
        t.updated_by = params[2];
        t.completed_at = params[3];
        t.completed_by = params[4];
        t.resolution_text = params[5];
        t.resolution_image = params[6];
        return { rows: [t] };
      }
      if (s.includes("UPDATE tasks SET csat_rating = $1")) {
        const targetId = Number(params[2]);
        const t = memDb.tasks.find(x => x.id === targetId);
        if (t) {
          t.csat_rating = params[0];
          t.csat_comment = params[1];
        }
        return { rows: [], rowCount: 1 };
      }
      if (s.includes("UPDATE tasks SET updated_at = NOW(), updated_by = $1 WHERE id = $2") || s.includes("UPDATE tasks SET updated_at = $1, updated_by = $2 WHERE id = $3")) {
        const targetId = params.length === 3 ? Number(params[2]) : Number(params[1]);
        const techUser = params.length === 3 ? params[1] : params[0];
        const t = memDb.tasks.find(x => x.id === targetId);
        if (t) t.updated_by = techUser;
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith("INSERT INTO equipments")) {
        const eq = {
          id: memDb.equipments.length + 1,
          name: params[0],
          sector: params[1],
          type: params[2],
          ip: params[3],
          anydesk: params[4],
          notes: params[5],
          port: params[6] || null,
          is_critical: Boolean(params[7]),
          isCritical: Boolean(params[7]),
          parentId: params[8] || null,
          parent_id: params[8] || null,
          scheduleMode: params[9] || "24x7",
          schedule_mode: params[9] || "24x7",
          workStart: params[10] || "07:00",
          workEnd: params[11] || "19:00",
          workDays: params[12] || "1,2,3,4,5",
          pings_total: 0,
          pings_success: 0,
          fail_count: 0,
          last_notified_status: "online",
          latency_history: "[]",
          latencyHistory: [],
          updatedAt: new Date().toISOString(),
          updatedBy: params[13] || "admin",
        };
        memDb.equipments.push(eq);
        return { rows: [eq] };
      }
      if (s.startsWith("INSERT INTO equipment_outages")) {
        const outg = {
          id: memDb.outages.length + 1,
          equipment_id: params[0],
          started_at: new Date().toISOString(),
          ended_at: null,
          duration_seconds: null,
          reason: params[1] || "Sem resposta ao ping ICMP",
        };
        memDb.outages.push(outg);
        return { rows: [outg] };
      }
      if (s.startsWith("UPDATE equipment_outages")) {
        const targetEqId = params[0];
        const outg = memDb.outages.find(o => Number(o.equipment_id) === Number(targetEqId) && !o.ended_at);
        if (outg) {
          outg.ended_at = new Date().toISOString();
          outg.duration_seconds = 180;
        }
        return { rows: [], rowCount: 1 };
      }
      if (s.includes("FROM equipment_outages") && s.includes("JOIN equipments")) {
        const rows = memDb.outages.map(o => {
          const eq = memDb.equipments.find(e => Number(e.id) === Number(o.equipment_id)) || {};
          return {
            id: o.id,
            equipmentId: o.equipment_id,
            equipmentName: eq.name || "Equipamento",
            sector: eq.sector || "Geral",
            ip: eq.ip || null,
            type: eq.type || "Computador",
            isCritical: Boolean(eq.is_critical),
            startedAt: o.started_at,
            endedAt: o.ended_at,
            durationSeconds: o.duration_seconds,
            reason: o.reason,
          };
        });
        return { rows };
      }
      if (s.includes("COUNT(*)::int AS \"totalOutages30d\"")) {
        const closed = memDb.outages.filter(o => o.ended_at);
        const open = memDb.outages.filter(o => !o.ended_at);
        const avgSecs = closed.length ? Math.round(closed.reduce((acc, c) => acc + (c.duration_seconds || 0), 0) / closed.length) : 0;
        return {
          rows: [{
            totalOutages30d: memDb.outages.length,
            openOutagesCount: open.length,
            mttrMinutes: closed.length ? Math.round((avgSecs / 60) * 10) / 10 : 0,
          }],
        };
      }
      if (s.includes("GROUP BY e.id, e.name") && s.includes("LIMIT 1")) {
        if (!memDb.outages.length) return { rows: [] };
        const eq = memDb.equipments.find(e => Number(e.id) === Number(memDb.outages[0].equipment_id));
        return { rows: [{ name: eq ? eq.name : "Switch CPD", count: memDb.outages.length }] };
      }
      if (s.includes("FROM equipment_outages WHERE equipment_id = $1 AND ended_at IS NULL")) {
        const open = memDb.outages.filter(o => Number(o.equipment_id) === Number(params[0]) && !o.ended_at);
        return { rows: open };
      }
      if (s.startsWith("UPDATE equipments")) {
        const targetId = Number(params[params.length - 1]);
        const eq = memDb.equipments.find(e => e.id === targetId);
        if (eq) {
          eq.pings_total = params[0];
          eq.pings_success = params[1];
          eq.fail_count = params[2];
          eq.last_notified_status = params[3];
          eq.latency_history = params[4];
          try { eq.latencyHistory = JSON.parse(params[4] || "[]"); } catch {}
        }
        return { rows: [], rowCount: 1 };
      }
      if (s.includes("WHERE ip IS NOT NULL LIMIT 1")) {
        const items = memDb.equipments.filter(e => e.ip);
        return { rows: items.slice(0, 1) };
      }
      if (s.includes("WHERE ip IS NOT NULL")) {
        return { rows: memDb.equipments.filter(e => e.ip) };
      }
      if (s.includes("FROM equipments") && !s.includes("WHERE id = $1") && !s.includes("SELECT id, ip FROM equipments")) {
        return {
          rows: memDb.equipments.map(e => {
            const parent = memDb.equipments.find(p => p.id === e.parentId);
            return {
              id: e.id,
              name: e.name,
              sector: e.sector,
              type: e.type,
              ip: e.ip,
              anydesk: e.anydesk,
              notes: e.notes,
              port: e.port,
              parentId: e.parentId || null,
              parent_id: e.parentId || null,
              parentName: parent ? parent.name : null,
              latencyHistory: e.latencyHistory || [],
              latency_history: JSON.stringify(e.latencyHistory || []),
              isCritical: Boolean(e.isCritical || e.is_critical),
              is_critical: Boolean(e.isCritical || e.is_critical),
              scheduleMode: e.scheduleMode || e.schedule_mode || "24x7",
              schedule_mode: e.schedule_mode || e.scheduleMode || "24x7",
              workStart: e.workStart || e.work_start || "07:00",
              workEnd: e.workEnd || e.work_end || "19:00",
              workDays: e.workDays || e.work_days || "1,2,3,4,5",
              pingsTotal: e.pings_total || 0,
              pings_total: e.pings_total || 0,
              pingsSuccess: e.pings_success || 0,
              pings_success: e.pings_success || 0,
              failCount: e.fail_count || 0,
              fail_count: e.fail_count || 0,
              lastNotifiedStatus: e.last_notified_status || "online",
              last_notified_status: e.last_notified_status || "online",
              lastSeenAt: e.lastSeenAt || null,
              updatedAt: e.updatedAt || new Date().toISOString(),
              updatedBy: e.updatedBy || "admin",
            };
          }),
        };
      }
      if (s.includes("FROM equipments WHERE id = $1")) {
        const eq = memDb.equipments.find(e => e.id === Number(params[0]));
        return { rows: eq ? [eq] : [] };
      }
      if (s.includes("pg_database_size")) {
        return { rows: [{ db_bytes: 8388608 }] };
      }
      if (s.includes("AS tasks_active")) {
        return {
          rows: [{
            tasks_active: memDb.tasks.length,
            tasks_deleted: 0,
            closures_total: 0,
            equipments_total: memDb.equipments.length,
            users_total: memDb.users.length,
            active_sessions: memDb.sessions.length,
            audit_logs_total: memDb.auditLogs.length,
          }],
        };
      }
      if (s.startsWith("VACUUM ANALYZE") || s.startsWith("DELETE FROM audit_logs") || s.startsWith("DELETE FROM equipment_outages") || s.startsWith("DELETE FROM sessions")) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [] };
    }

    require.cache[dbPath] = {
      id: dbPath,
      filename: dbPath,
      loaded: true,
      exports: { query: mockQuery, pool: { connect: async () => ({ query: mockQuery, release() {} }), end: async () => {} } },
    };
    require.cache[cronPath] = {
      id: cronPath,
      filename: cronPath,
      loaded: true,
      exports: { startCron: () => {} },
    };

    process.env.PORT = String(portToTest);
    process.env.CSL_AGENT_TOKEN = process.env.CSL_AGENT_TOKEN || "ci_test_agent_token_2026";
    process.env.RUSTDESK_DEFAULT_PASSWORD = process.env.RUSTDESK_DEFAULT_PASSWORD || "ci_test_vault_pw";
    require(path.join(ROOT, "server.js"));
    await new Promise(r => setTimeout(r, 400));
  }

  // Autenticacao Admin
  const loginRes = await requestHttp("POST", "/login", { username: "admin", password: process.env.ADMIN_PASSWORD || "admin" }, {}, portToTest);
  let adminPass = "admin";
  let finalLoginRes = loginRes;
  if (loginRes.status !== 200) {
    finalLoginRes = await requestHttp("POST", "/login", { username: "admin", password: "admin123" }, {}, portToTest);
    if (finalLoginRes.status === 200) adminPass = "admin123";
  }
  assert.strictEqual(finalLoginRes.status, 200, "Login do admin deve responder 200");
  cookie = finalLoginRes.headers["set-cookie"][0].split(";")[0];
  console.log("  [ok] POST /login (sessao admin)");

  // Telemetria e manutencao do banco (VACUUM ANALYZE)
  const maintRes = await requestHttp("POST", "/admin/db-maintenance", {}, { Cookie: cookie }, portToTest);
  assert.strictEqual(maintRes.status, 200, "POST /admin/db-maintenance deve retornar 200 para Admin");
  assert.strictEqual(maintRes.json.ok, true, "Manutencao do banco deve retornar ok: true");
  const healthRes = await requestHttp("GET", "/admin/health", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(healthRes.status, 200, "Telemetria deve retornar 200");
  assert.strictEqual(healthRes.json.dbOk, true, "Banco de dados deve estar online");
  assert(healthRes.json.lastMaintenance && healthRes.json.lastMaintenance.ok, "Telemetria deve expor lastMaintenance apos VACUUM ANALYZE");
  console.log(`  [ok] GET /admin/health & POST /admin/db-maintenance (${healthRes.json.dbLatencyMs}ms, ${healthRes.json.nodeMemoryMb}MB RSS)`);

  // Painel principal, compressao Gzip e headers HTTP
  const indexRes = await requestHttp("GET", "/", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(indexRes.status, 200);
  assert.strictEqual(indexRes.isGzip, true, "Respostas HTML devem ser compactadas com Gzip");
  assert.strictEqual(indexRes.headers["x-content-type-options"], "nosniff");
  assert.strictEqual(indexRes.headers["x-frame-options"], "SAMEORIGIN");
  console.log("  [ok] GET / (gzip + security headers)");

  // Monitoramento de rede (NOC)
  console.log("\n[suite 3/5] Monitoramento NOC, topologia, diagnostico e agente Windows");

  const switchRes = await requestHttp("POST", "/equipments", {
    name: "Switch Core Sala Servidores",
    sector: "CPD",
    type: "Switch / Wi-Fi",
    ip: "127.0.0.1",
    isCritical: true,
  }, { Cookie: cookie }, portToTest);
  assert.strictEqual(switchRes.status, 201);

  const pcRes = await requestHttp("POST", "/equipments", {
    name: "Terminal Posto 01",
    sector: "Recepção",
    type: "Computador",
    ip: "127.0.0.1",
    port: portToTest,
    parentId: switchRes.json.id,
  }, { Cookie: cookie }, portToTest);
  assert.strictEqual(pcRes.status, 201);
  assert.strictEqual(pcRes.json.parentId, switchRes.json.id, "Dispositivo filho deve registrar parentId");

  const listEqRes = await requestHttp("GET", "/equipments", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(listEqRes.status, 200);
  const foundPc = listEqRes.json.find(e => e.id === pcRes.json.id);
  assert(foundPc && foundPc.parentName === "Switch Core Sala Servidores", "Listagem deve resolver parentName via JOIN");
  console.log(`  [ok] Topologia parent_id (${foundPc.name} -> ${foundPc.parentName})`);

  const pingRes = await requestHttp("GET", "/equipments/ping", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(pingRes.status, 200);
  const pcPing = pingRes.json.results[pcRes.json.id];
  assert(pcPing && pcPing.online === true, "Ping para 127.0.0.1 deve retornar online");
  assert.strictEqual(pcPing.portOpen, true, `Porta TCP ${portToTest} deve ser detectada como Aberta`);
  assert(Array.isArray(pcPing.latencyHistory), "latencyHistory deve retornar array para o sparkline");
  console.log(`  [ok] GET /equipments/ping (TCP:${portToTest} aberta, historico=${pcPing.latencyHistory.length})`);

  const startDiag = Date.now();
  const diagRes = await requestHttp("POST", `/equipments/${pcRes.json.id}/diagnose`, null, { Cookie: cookie }, portToTest);
  const diagDuration = Date.now() - startDiag;
  assert.strictEqual(diagRes.status, 200);
  assert(diagRes.json.ping && typeof diagRes.json.ping.ok === "boolean", "Diagnostico deve conter resultado ICMP");
  assert(diagRes.json.port && diagRes.json.port.open === true, "Diagnostico deve confirmar porta TCP");
  assert(diagRes.json.traceroute, "Diagnostico deve conter saida de rota");
  console.log(`  [ok] POST /equipments/:id/diagnose (${diagDuration}ms)`);

  const scanRes = await requestHttp("POST", "/network/scan", {
    subnet: "127.0.0",
    start: 1,
    end: 2,
  }, { Cookie: cookie }, portToTest);
  assert.strictEqual(scanRes.status, 200);
  assert.strictEqual(scanRes.json.totalScanned, 2);
  assert(scanRes.json.aliveCount >= 1, "Host 127.0.0.1 deve responder ao scan");
  const localScan = scanRes.json.results.find(r => r.ip === "127.0.0.1");
  assert(localScan && localScan.registered === true, "Host ja cadastrado deve retornar registered: true");
  console.log(`  [ok] POST /network/scan (${scanRes.json.aliveCount}/${scanRes.json.totalScanned} ativos)`);

  let sseConnected = false;
  const sseReq = http.request(
    { hostname: "127.0.0.1", port: portToTest, path: "/events", method: "GET", headers: { Cookie: cookie } },
    res => {
      if (res.statusCode === 200) sseConnected = true;
      res.on("data", () => {});
    }
  );
  sseReq.end();
  await new Promise(r => setTimeout(r, 120));
  assert.strictEqual(sseConnected, true, "Conexao SSE com /events deve responder 200");
  sseReq.destroy();
  console.log("  [ok] GET /events (stream SSE)");

  const businessPc = await requestHttp("POST", "/equipments", {
    name: "PC Administrativo Financeiro",
    sector: "Financeiro",
    type: "Computador",
    ip: "127.0.0.1",
    scheduleMode: "business",
    workStart: "07:00",
    workEnd: "19:00",
    workDays: "1,2,3,4,5",
  }, { Cookie: cookie }, portToTest);
  assert.strictEqual(businessPc.status, 201);
  assert.strictEqual(businessPc.json.scheduleMode, "business");

  const listSchedRes = await requestHttp("GET", "/equipments", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(listSchedRes.status, 200);
  const foundSched = listSchedRes.json.find(e => e.id === businessPc.json.id);
  assert(foundSched && foundSched.scheduleMode === "business");
  console.log(`  [ok] Janela de expediente (${foundSched.scheduleMode} ${foundSched.workStart}-${foundSched.workEnd})`);

  const outagesRes = await requestHttp("GET", "/equipments/outages", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(outagesRes.status, 200);
  assert(Array.isArray(outagesRes.json.outages));
  assert(outagesRes.json.stats && typeof outagesRes.json.stats.totalOutages30d === "number");
  assert(typeof outagesRes.json.stats.mttrMinutes === "number");
  console.log(`  [ok] GET /equipments/outages (MTTR=${outagesRes.json.stats.mttrMinutes} min)`);

  const hbUnauth = await requestHttp("POST", "/api/agent/heartbeat", {
    ip: "127.0.0.1",
    hostname: "TEST-PC"
  }, {}, portToTest);
  assert.strictEqual(hbUnauth.status, 401, "Heartbeat sem token deve retornar 401");

  const agentToken = process.env.CSL_AGENT_TOKEN || "ci_test_agent_token_2026";
  const hbRes = await requestHttp("POST", "/api/agent/heartbeat", {
    ip: "127.0.0.1",
    hostname: "TEST-PC",
    diskFreeGb: 120,
    diskTotalGb: 240,
    ramFreeGb: 4.2,
    ramTotalGb: 8.0,
    osVersion: "Windows 11 Pro"
  }, { "X-CSL-Agent-Token": agentToken }, portToTest);
  assert.strictEqual(hbRes.status, 200);
  assert(hbRes.json.ok);

  const telemRes = await requestHttp("GET", "/equipments/2/telemetry", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(telemRes.status, 200);
  assert.strictEqual(telemRes.json.agentConnected, true);
  assert.strictEqual(telemRes.json.telemetry.hostname, "TEST-PC");
  console.log("  [ok] POST /api/agent/heartbeat & GET /equipments/:id/telemetry");

  const remoteRes = await requestHttp("POST", "/equipments/2/remote-launch", { tool: "rustdesk" }, { Cookie: cookie }, portToTest);
  assert.strictEqual(remoteRes.status, 200);
  assert(remoteRes.json.ok && remoteRes.json.launchUrl.startsWith("rustdesk://"));
  console.log("  [ok] POST /equipments/:id/remote-launch");

  const auditRes = await requestHttp("GET", "/admin/audit-logs", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(auditRes.status, 200);
  assert(Array.isArray(auditRes.json.logs) && auditRes.json.logs.length > 0);
  console.log(`  [ok] GET /admin/audit-logs (${auditRes.json.logs.length} entradas)`);

  const rogueRes = await requestHttp("GET", "/noc/rogue-devices", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(rogueRes.status, 200);
  assert(typeof rogueRes.json.count === "number");
  console.log(`  [ok] GET /noc/rogue-devices (${rogueRes.json.count} detectados)`);

  // Fluxo de chamados, webhooks e CSAT
  console.log("\n[suite 4/5] Service Desk, webhooks WhatsApp e avaliacao CSAT");

  const taskRes = await requestHttp("POST", "/public/tasks", {
    requester: "Dra. Camila",
    sector: "Enfermagem",
    category: "Impressora",
    title: "Etiquetadora parou de imprimir",
    description: "Luz vermelha piscando",
    requesterPhone: "(21) 98765-4321",
  }, {}, portToTest);
  assert.strictEqual(taskRes.status, 201);
  const createdTaskId = taskRes.json.id;
  assert.strictEqual(taskRes.json.task.requesterPhone, "5521987654321");
  console.log(`  [ok] POST /public/tasks (chamado #${createdTaskId})`);

  const whAssumir = await requestHttp("POST", "/public/evolution-webhook", {
    event: "messages.upsert",
    data: {
      key: { remoteJid: "5511999990000@s.whatsapp.net", fromMe: false },
      pushName: "Suporte TI",
      message: { conversation: `assumir ${createdTaskId}` },
    },
  }, {}, portToTest);
  assert.strictEqual(whAssumir.status, 200);
  assert.strictEqual(whAssumir.json.status, "task_assigned");

  const whConcluir = await requestHttp("POST", "/public/evolution-webhook", {
    event: "messages.upsert",
    data: {
      key: { remoteJid: "5511999990000@s.whatsapp.net", fromMe: false },
      pushName: "Suporte TI",
      message: { conversation: `concluir ${createdTaskId} Bobina de etiquetas substituída` },
    },
  }, {}, portToTest);
  assert.strictEqual(whConcluir.status, 200);
  assert.strictEqual(whConcluir.json.status, "task_completed");
  console.log("  [ok] POST /public/evolution-webhook (comandos assumir/concluir)");

  const claimRes = await requestHttp("POST", `/tasks/${createdTaskId}/claim`, null, { Cookie: cookie }, portToTest);
  assert.strictEqual(claimRes.status, 200);
  assert.strictEqual(claimRes.json.assignedTo, "admin");
  console.log("  [ok] POST /tasks/:id/claim");

  const csatRes = await requestHttp("POST", `/public/tasks/${createdTaskId}/csat`, {
    rating: 5,
    comment: "Atendimento rapido da equipe de TI.",
  }, {}, portToTest);
  assert.strictEqual(csatRes.status, 200);
  assert.strictEqual(csatRes.json.rating, 5);
  console.log("  [ok] POST /public/tasks/:id/csat");

  const singlePingRes = await requestHttp("GET", `/equipments/${pcRes.json.id}/ping`, null, { Cookie: cookie }, portToTest);
  assert.strictEqual(singlePingRes.status, 200);
  assert.strictEqual(singlePingRes.json.online, true);

  const batchPrintRes = await requestHttp("GET", "/equipments/batch-print", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(batchPrintRes.status, 200);
  const qrBatchRes = await requestHttp("GET", "/equipments/qr-batch", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(qrBatchRes.status, 200);
  console.log("  [ok] GET /equipments/:id/ping & /equipments/batch-print");

  // Controles de seguranca e RBAC
  console.log("\n[suite 5/5] Controles de seguranca (WAF, Magic Bytes, CSRF e RBAC)");

  const indexHtmlContent = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
  const nocHtmlContent = fs.readFileSync(path.join(__dirname, "public", "noc.html"), "utf8");
  assert(!indexHtmlContent.includes("?password=") && !nocHtmlContent.includes("?password="), "HTML nao deve expor senha remota hardcoded");
  const adhocRemoteRes = await requestHttp("POST", "/remote-launch", {
    tool: "rustdesk",
    ip: "192.168.2.55",
    name: "Estação Recepção",
    sector: "Recepção",
    taskId: createdTaskId,
  }, { Cookie: cookie }, portToTest);
  assert.strictEqual(adhocRemoteRes.status, 200);
  assert(adhocRemoteRes.json.ok && adhocRemoteRes.json.launchUrl.startsWith("rustdesk://192.168.2.55?password="));
  console.log("  [ok] Cofre remoto (/remote-launch sem exposicao no cliente)");

  const honeypotRes = await requestHttp("GET", "/.env", null, {
    "X-Simulated-Attacker-Ip": "203.0.113.99",
  }, portToTest);
  assert.strictEqual(honeypotRes.status, 403);
  assert.strictEqual(honeypotRes.json.code, "WAF_BLOCKED");
  assert.strictEqual(honeypotRes.json.attackType, "HONEYPOT_TRAP");

  const jailedIpRes = await requestHttp("GET", "/public/meta", null, {
    "X-Simulated-Attacker-Ip": "203.0.113.99",
  }, portToTest);
  assert.strictEqual(jailedIpRes.status, 403);
  assert.strictEqual(jailedIpRes.json.code, "WAF_IP_JAIL");

  const sqliWafRes = await requestHttp("GET", "/public/meta?id=1%20UNION%20SELECT%20password%20FROM%20users", null, {
    "X-Simulated-Attacker-Ip": "203.0.113.100",
  }, portToTest);
  assert.strictEqual(sqliWafRes.status, 403);
  assert.strictEqual(sqliWafRes.json.attackType, "EXPLOIT_SIGNATURE");
  console.log("  [ok] WAF interno, rotas honeypot e quarentena de IP");

  const fakeExeBuffer = Buffer.from("4d5a90000300000004000000ffff0000b8000000", "hex");
  const fakeExeDataUrl = `data:image/png;base64,${fakeExeBuffer.toString("base64")}`;
  const maliciousUploadRes = await requestHttp("POST", "/public/tasks", {
    requester: "Pentester",
    sector: "TI",
    category: "Segurança",
    title: "Teste de Upload Camuflado",
    attachment: fakeExeDataUrl,
  }, {}, portToTest);
  assert.strictEqual(maliciousUploadRes.status, 400);
  assert(maliciousUploadRes.json.error.includes("Magic Bytes"));

  const validPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const validUploadRes = await requestHttp("POST", "/public/tasks", {
    requester: "Enf. Marcos",
    sector: "Enfermagem",
    category: "Hardware",
    title: "Foto real do monitor",
    attachment: `data:image/png;base64,${validPngBase64}`,
  }, {}, portToTest);
  assert.strictEqual(validUploadRes.status, 201);
  console.log("  [ok] Validacao binaria de uploads (Magic Bytes)");

  const meHeadersRes = await requestHttp("GET", "/me", null, { Cookie: cookie }, portToTest);
  assert.strictEqual(meHeadersRes.headers["access-control-allow-origin"], undefined);
  assert(meHeadersRes.headers["content-security-policy"] && meHeadersRes.headers["content-security-policy"].includes("default-src 'self'"));
  assert.strictEqual(meHeadersRes.headers["cross-origin-opener-policy"], "same-origin");

  const csrfAttackRes = await requestHttp("POST", "/tasks", {
    title: "Chamado forjado via CSRF",
  }, {
    Cookie: cookie,
    Origin: "https://site-malicioso-phishing.com",
  }, portToTest);
  assert.strictEqual(csrfAttackRes.status, 403);
  assert.strictEqual(csrfAttackRes.json.code, "CSRF_ORIGIN_MISMATCH");
  console.log("  [ok] Politicas CSP, COOP e validacao Anti-CSRF");

  if (!isLiveMode) {
    const techLoginRes = await requestHttp("POST", "/login", { username: "tecnico1", password: "tech123" }, {}, portToTest);
    assert.strictEqual(techLoginRes.status, 200);
    const techSetCookie = techLoginRes.headers["set-cookie"] || [];
    const techCookie = techSetCookie.map(c => c.split(";")[0]).join("; ");
    assert(techCookie.includes("session_id="));

    const techNocPageRes = await requestHttp("GET", "/noc", null, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techNocPageRes.status, 302);
    assert(String(techNocPageRes.headers.location || "").includes("noc_denied=1"));

    const techDelEqRes = await requestHttp("DELETE", `/equipments/1`, null, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techDelEqRes.status, 403);

    const techAuditRes = await requestHttp("GET", "/admin/audit-logs", null, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techAuditRes.status, 403);

    const techScanRes = await requestHttp("POST", "/network/scan", { subnet: "127.0.0", start: 1, end: 2 }, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techScanRes.status, 403);

    const techDbMaintRes = await requestHttp("POST", "/admin/db-maintenance", {}, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techDbMaintRes.status, 403);

    const techEditTaskRes = await requestHttp("PUT", `/tasks/${createdTaskId}/edit`, {
      priority: "Alta",
      category: "Rede / Internet",
    }, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techEditTaskRes.status, 200);

    const techDelTaskRes = await requestHttp("DELETE", `/tasks/${createdTaskId}`, {
      reason: "Tentativa de exclusão por não-dono",
    }, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techDelTaskRes.status, 403);

    const techClaimRes = await requestHttp("POST", `/tasks/${createdTaskId}/claim`, {}, { Cookie: techCookie }, portToTest);
    assert.strictEqual(techClaimRes.status, 200);
    const listTasksRes = await requestHttp("GET", "/tasks", null, { Cookie: techCookie }, portToTest);
    assert.strictEqual(listTasksRes.status, 200);
    const claimedTask = (listTasksRes.json || []).find(t => Number(t.id) === Number(createdTaskId));
    assert(claimedTask && claimedTask.assignedTo === "tecnico1");

    const wrongPassRes = await requestHttp("PUT", "/me/password", {
      currentPassword: "wrong_password",
      newPassword: "newTechPass2026",
    }, { Cookie: techCookie }, portToTest);
    assert.strictEqual(wrongPassRes.status, 401);

    const okPassRes = await requestHttp("PUT", "/me/password", {
      currentPassword: "tech123",
      newPassword: "newTechPass2026",
    }, { Cookie: techCookie }, portToTest);
    assert.strictEqual(okPassRes.status, 200);
    assert(okPassRes.json && okPassRes.json.ok);
    console.log("  [ok] Isolamento RBAC (admin vs tech) e alteracao de senha propria");
  }

  console.log("\n[ok] Todos os testes de integracao passaram.\n");
  process.exit(0);
})().catch(err => {
  console.error("\n[FAIL] Erro na execucao dos testes:", err);
  process.exit(1);
});

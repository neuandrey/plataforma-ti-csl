-- Schema principal PostgreSQL (idempotente)

-- USERS
CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  username      VARCHAR(120)  NOT NULL UNIQUE,
  password_hash TEXT          NOT NULL,
  role          VARCHAR(30)   NOT NULL DEFAULT 'tech',
  active        BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- SESSIONS
CREATE TABLE IF NOT EXISTS sessions (
  token      VARCHAR(128) PRIMARY KEY,
  user_id    BIGINT       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ  NOT NULL,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- TASKS
CREATE TABLE IF NOT EXISTS tasks (
  id               BIGSERIAL PRIMARY KEY,
  title            VARCHAR(200)  NOT NULL,
  description      TEXT          NOT NULL DEFAULT '',
  category         VARCHAR(50)   NOT NULL DEFAULT 'Outros',
  priority         VARCHAR(20)   NOT NULL DEFAULT 'Média',
  status           VARCHAR(20)   NOT NULL DEFAULT 'open',
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_by       VARCHAR(120),
  updated_at       TIMESTAMPTZ,
  updated_by       VARCHAR(120),
  completed_at     TIMESTAMPTZ,
  completed_by     VARCHAR(120),
  resolution_text  TEXT,
  resolution_image TEXT,
  requester        VARCHAR(120),
  sector           VARCHAR(80),
  attachment_url   TEXT,
  attachment_type  VARCHAR(20),
  requester_ip     VARCHAR(60),
  requester_phone  VARCHAR(30),
  csat_rating      SMALLINT,
  csat_comment     TEXT,
  sla_warned_at    TIMESTAMPTZ,
  status_note      TEXT,
  deleted_at       TIMESTAMPTZ,
  deleted_by       VARCHAR(120),
  deleted_reason   TEXT
);

-- EQUIPMENTS (Catálogo de IPs / AnyDesk / Impressoras)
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
ALTER TABLE equipments ADD COLUMN IF NOT EXISTS parent_id BIGINT REFERENCES equipments(id) ON DELETE SET NULL;
ALTER TABLE equipments ADD COLUMN IF NOT EXISTS latency_history TEXT DEFAULT '[]';
ALTER TABLE equipments ADD COLUMN IF NOT EXISTS schedule_mode VARCHAR(20) DEFAULT '24x7';
ALTER TABLE equipments ADD COLUMN IF NOT EXISTS work_start VARCHAR(10) DEFAULT '07:00';
ALTER TABLE equipments ADD COLUMN IF NOT EXISTS work_end VARCHAR(10) DEFAULT '19:00';
ALTER TABLE equipments ADD COLUMN IF NOT EXISTS work_days VARCHAR(30) DEFAULT '1,2,3,4,5';

-- HISTÓRICO DE INCIDENTES / QUEDAS (NOC OUTAGES & MTTR)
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

-- TASK HISTORY
CREATE TABLE IF NOT EXISTS task_history (
  id          BIGSERIAL PRIMARY KEY,
  task_id     BIGINT       NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  by_username VARCHAR(120),
  action      VARCHAR(30)  NOT NULL,
  text        TEXT         NOT NULL
);

-- Fechamentos diarios e colunas de BI

-- Tabela mestre de fechamentos diários
CREATE TABLE IF NOT EXISTS day_closures (
  id             BIGSERIAL PRIMARY KEY,
  closure_date   DATE         NOT NULL,
  closed_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  closed_by      VARCHAR(120) NOT NULL,
  task_count     INT          NOT NULL DEFAULT 0
);

-- Colunas de vínculo ao fechamento em tasks (migration segura com IF NOT EXISTS)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'closure_id'
  ) THEN
    ALTER TABLE tasks ADD COLUMN closure_id BIGINT REFERENCES day_closures(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'closed_in_batch_at'
  ) THEN
    ALTER TABLE tasks ADD COLUMN closed_in_batch_at TIMESTAMPTZ;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'export_ready'
  ) THEN
    ALTER TABLE tasks ADD COLUMN export_ready BOOLEAN NOT NULL DEFAULT FALSE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'requester_phone'
  ) THEN
    ALTER TABLE tasks ADD COLUMN requester_phone VARCHAR(30);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'csat_rating'
  ) THEN
    ALTER TABLE tasks ADD COLUMN csat_rating SMALLINT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'csat_comment'
  ) THEN
    ALTER TABLE tasks ADD COLUMN csat_comment TEXT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'sla_warned_at'
  ) THEN
    ALTER TABLE tasks ADD COLUMN sla_warned_at TIMESTAMPTZ;
  END IF;
END
$$;

-- Constraint para garantir role válido (idempotente)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_name = 'users' AND constraint_name = 'chk_role'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT chk_role CHECK (role IN ('admin', 'tech'));
  END IF;
END
$$;

-- Indices de consulta
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at    ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_tasks_status           ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_priority         ON tasks(priority);
CREATE INDEX IF NOT EXISTS idx_tasks_created_at       ON tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_history_task_id   ON task_history(task_id, at);
CREATE INDEX IF NOT EXISTS idx_tasks_closure_id       ON tasks(closure_id);
CREATE INDEX IF NOT EXISTS idx_tasks_export_ready     ON tasks(export_ready) WHERE export_ready = TRUE;
CREATE INDEX IF NOT EXISTS idx_tasks_csat_rating      ON tasks(csat_rating);
CREATE INDEX IF NOT EXISTS idx_tasks_sla              ON tasks(status, priority, sla_warned_at, created_at);
CREATE INDEX IF NOT EXISTS idx_users_active           ON users(active);
CREATE INDEX IF NOT EXISTS idx_day_closures_date      ON day_closures(closure_date DESC);

-- Trilha de auditoria de seguranca e operacoes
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


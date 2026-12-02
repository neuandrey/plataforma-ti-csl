-- Migration incremental: suporte a fechamentos diarios (day_closures)

-- 1. Tabela mestre de fechamentos (cria apenas se não existir)
CREATE TABLE IF NOT EXISTS day_closures (
  id           BIGSERIAL PRIMARY KEY,
  closure_date DATE         NOT NULL,
  closed_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  closed_by    VARCHAR(120) NOT NULL,
  task_count   INT          NOT NULL DEFAULT 0
);

-- 2. Coluna de vínculo ao fechamento em tasks
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'closure_id'
  ) THEN
    ALTER TABLE tasks
      ADD COLUMN closure_id BIGINT REFERENCES day_closures(id) ON DELETE SET NULL;
    RAISE NOTICE 'Coluna closure_id adicionada.';
  ELSE
    RAISE NOTICE 'Coluna closure_id ja existe, pulando.';
  END IF;
END
$$;

-- 3. Coluna de timestamp do batch
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'closed_in_batch_at'
  ) THEN
    ALTER TABLE tasks ADD COLUMN closed_in_batch_at TIMESTAMPTZ;
    RAISE NOTICE 'Coluna closed_in_batch_at adicionada.';
  ELSE
    RAISE NOTICE 'Coluna closed_in_batch_at ja existe, pulando.';
  END IF;
END
$$;

-- 4. Flag export_ready para BI
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'tasks' AND column_name = 'export_ready'
  ) THEN
    ALTER TABLE tasks ADD COLUMN export_ready BOOLEAN NOT NULL DEFAULT FALSE;
    RAISE NOTICE 'Coluna export_ready adicionada.';
  ELSE
    RAISE NOTICE 'Coluna export_ready ja existe, pulando.';
  END IF;
END
$$;

-- 5. Constraint de role válido em users (seguro se já existir)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_name = 'users' AND constraint_name = 'chk_role'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT chk_role CHECK (role IN ('admin', 'tech'));
    RAISE NOTICE 'Constraint chk_role adicionada.';
  ELSE
    RAISE NOTICE 'Constraint chk_role ja existe, pulando.';
  END IF;
END
$$;

-- 6. Índices de performance
CREATE INDEX IF NOT EXISTS idx_tasks_closure_id   ON tasks(closure_id);
CREATE INDEX IF NOT EXISTS idx_tasks_export_ready ON tasks(export_ready) WHERE export_ready = TRUE;
CREATE INDEX IF NOT EXISTS idx_users_active       ON users(active);
CREATE INDEX IF NOT EXISTS idx_day_closures_date  ON day_closures(closure_date DESC);

-- Verificação final: mostre as colunas novas
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_name = 'tasks'
  AND column_name IN ('closure_id', 'closed_in_batch_at', 'export_ready')
ORDER BY column_name;
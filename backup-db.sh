#!/usr/bin/env bash
# Rotina diaria de backup do PostgreSQL com retencao de 30 dias
set -euo pipefail

APP_DIR="/home/csl/plataforma-ti-csl"
BACKUP_DIR="/home/csl/backups/ti-csl"
RETENTION_DAYS=30
TIMESTAMP=$(date +"%Y-%m-%d_%H-%M-%S")
BACKUP_FILE="${BACKUP_DIR}/ti_csl_${TIMESTAMP}.sql.gz"

mkdir -p "${BACKUP_DIR}"

if [ ! -f "${APP_DIR}/.env" ]; then
  echo "[$(date +'%F %T')] [ERROR] Arquivo ${APP_DIR}/.env nao encontrado." >&2
  exit 1
fi

DB_URL=$(grep -E '^DATABASE_URL=' "${APP_DIR}/.env" | head -n 1 | cut -d '=' -f2- | tr -d '\r"'"'")

if [ -z "${DB_URL}" ]; then
  echo "[$(date +'%F %T')] [ERROR] DATABASE_URL vazia no .env" >&2
  exit 1
fi

echo "[$(date +'%F %T')] [INFO] Iniciando dump do banco PostgreSQL..."
pg_dump --dbname="${DB_URL}" --no-owner --no-privileges | gzip -9 > "${BACKUP_FILE}"

if [ ! -s "${BACKUP_FILE}" ]; then
  echo "[$(date +'%F %T')] [ERROR] Arquivo de backup gerado vazio." >&2
  rm -f "${BACKUP_FILE}"
  exit 1
fi

SIZE=$(du -h "${BACKUP_FILE}" | cut -f1)
echo "[$(date +'%F %T')] [OK] Backup salvo: ${BACKUP_FILE} (${SIZE})"

find "${BACKUP_DIR}" -type f -name "ti_csl_*.sql.gz" -mtime +${RETENTION_DAYS} -delete
echo "[$(date +'%F %T')] [INFO] Retencao aplicada (ultimos ${RETENTION_DAYS} dias)."

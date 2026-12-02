#!/usr/bin/env bash
# Provisionamento de producao (PM2 + Systemd + Crontab de backup)
set -euo pipefail

APP_DIR="/home/csl/plataforma-ti-csl"
BACKUP_DIR="/home/csl/backups/ti-csl"

echo "----------------------------------------------------"
echo " Configurando ambiente de producao TI.CSL (Ubuntu)"
echo "----------------------------------------------------"

cd "${APP_DIR}"
mkdir -p "${APP_DIR}/logs" "${BACKUP_DIR}"

sed -i 's/\r$//' "${APP_DIR}/backup-db.sh"
chmod +x "${APP_DIR}/backup-db.sh"

if ! command -v pm2 >/dev/null 2>&1; then
  echo "[INFO] Instalando PM2 globalmente..."
  sudo npm install -g pm2
fi

echo "[INFO] Registrando processo no PM2..."
pm2 delete all >/dev/null 2>&1 || true
fuser -k 1890/tcp >/dev/null 2>&1 || true
sleep 1
pm2 start "${APP_DIR}/ecosystem.config.js"
pm2 save

echo "[INFO] Executando backup inicial do PostgreSQL..."
"${APP_DIR}/backup-db.sh"

CRON_CMD="0 23 * * * ${APP_DIR}/backup-db.sh >> ${BACKUP_DIR}/backup.log 2>&1"
( crontab -l 2>/dev/null | grep -v "${APP_DIR}/backup-db.sh" || true; echo "${CRON_CMD}" ) | crontab -

echo ""
echo "[OK] Ambiente configurado:"
echo "  - Processo PM2: ti-csl"
echo "  - Backups diarios: ${BACKUP_DIR} (23:00)"
echo ""
echo "Para habilitar inicializacao no boot do sistema, execute:"
pm2 startup systemd -u "$USER" --hp "$HOME" | grep -E "sudo env" || true

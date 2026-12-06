#!/usr/bin/env bash
set -euo pipefail

: "${TELEGRAM_BOT_TOKEN:?Укажите TELEGRAM_BOT_TOKEN}"
: "${TELEGRAM_WEBHOOK_SECRET:?Укажите TELEGRAM_WEBHOOK_SECRET}"
: "${WORKER_BASE_URL:?Укажите WORKER_BASE_URL (например https://free-telegram-coding-agent.user.workers.dev)}"

WEBHOOK_URL="${WORKER_BASE_URL%/}/webhook/telegram"

curl -fsS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d "{
    \"url\": \"${WEBHOOK_URL}\",
    \"secret_token\": \"${TELEGRAM_WEBHOOK_SECRET}\",
    \"allowed_updates\": [\"message\", \"callback_query\"]
  }"

echo ""
echo "Проверка getWebhookInfo:"
curl -fsS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
echo ""

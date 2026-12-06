$ErrorActionPreference = "Stop"

$workerBase = if ($env:WORKER_BASE_URL) { $env:WORKER_BASE_URL.TrimEnd('/') } else {
    $inputUrl = Read-Host "Введите WORKER_BASE_URL (Enter для https://free-telegram-coding-agent.janjez8.workers.dev)"
    if ($inputUrl) { $inputUrl.TrimEnd('/') } else { "https://free-telegram-coding-agent.janjez8.workers.dev" }
}

$webhookSecret = if ($env:TELEGRAM_WEBHOOK_SECRET) { $env:TELEGRAM_WEBHOOK_SECRET.Trim() } else {
    (Read-Host "Введите TELEGRAM_WEBHOOK_SECRET").Trim()
}
if (-not $webhookSecret) { throw "TELEGRAM_WEBHOOK_SECRET обязателен." }

$setupUrl = "$workerBase/internal/setup-webhook"
Write-Host "Регистрация Telegram Webhook через Cloudflare Worker ($setupUrl)..." -ForegroundColor Cyan

$resp = & curl.exe -fsS -X POST $setupUrl -H "X-Telegram-Bot-Api-Secret-Token: $webhookSecret"
if ($LASTEXITCODE -ne 0) {
    throw "Ошибка при вызове $setupUrl (код $LASTEXITCODE). Проверьте TELEGRAM_WEBHOOK_SECRET и деплой Worker."
}
$resp

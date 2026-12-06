$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $env:TELEGRAM_BOT_TOKEN) { throw "Укажите TELEGRAM_BOT_TOKEN" }
if (-not $env:TELEGRAM_WEBHOOK_SECRET) { throw "Укажите TELEGRAM_WEBHOOK_SECRET" }
if (-not $env:WORKER_BASE_URL) { throw "Укажите WORKER_BASE_URL" }

$webhookUrl = "$($env:WORKER_BASE_URL.TrimEnd('/'))/webhook/telegram"
$body = @{
    url = $webhookUrl
    secret_token = $env:TELEGRAM_WEBHOOK_SECRET
    allowed_updates = @("message")
} | ConvertTo-Json

$resp = Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$($env:TELEGRAM_BOT_TOKEN)/setWebhook" -ContentType "application/json" -Body $body
$resp | ConvertTo-Json -Depth 4

$info = Invoke-RestMethod -Method Get -Uri "https://api.telegram.org/bot$($env:TELEGRAM_BOT_TOKEN)/getWebhookInfo"
$info | ConvertTo-Json -Depth 4

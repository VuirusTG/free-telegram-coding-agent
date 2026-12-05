$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$workerDir = Join-Path $repoRoot "apps\telegram-worker"
$wranglerPath = Join-Path $workerDir "wrangler.toml"

Write-Host "=== 1. Проверка авторизации Cloudflare Wrangler ===" -ForegroundColor Cyan
Push-Location $workerDir
try {
    $whoamiOut = & npx wrangler whoami 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0 -or $whoamiOut -match "not authenticated") {
        Write-Host "Требуется вход в Cloudflare. Откроется окно браузера..." -ForegroundColor Yellow
        & npx wrangler login
        if ($LASTEXITCODE -ne 0) { throw "Не удалось выполнить wrangler login." }
    } else {
        Write-Host $whoamiOut.Trim()
    }

    Write-Host "`n=== 2. Проверка/создание базы данных D1 (coding_agent_db) ===" -ForegroundColor Cyan
    $d1ListJson = & npx wrangler d1 list --json 2>$null | Out-String
    $dbId = $null
    if ($d1ListJson) {
        try {
            $dbs = $d1ListJson | ConvertFrom-Json
            $existing = $dbs | Where-Object { $_.name -eq "coding_agent_db" } | Select-Object -First 1
            if ($existing -and $existing.uuid) {
                $dbId = $existing.uuid
                Write-Host "Найдена существующая D1 база coding_agent_db: $dbId" -ForegroundColor Green
            }
        } catch {}
    }

    if (-not $dbId) {
        $createOut = & npx wrangler d1 create coding_agent_db 2>&1 | Out-String
        Write-Host $createOut
        if ($createOut -match 'database_id\s*=\s*"([0-9a-fA-F-]+)"') {
            $dbId = $Matches[1]
        } elseif ($createOut -match '"uuid":\s*"([0-9a-fA-F-]+)"') {
            $dbId = $Matches[1]
        }
    }

    if (-not $dbId) {
        throw "Не удалось определить database_id для coding_agent_db. Укажите его вручную в wrangler.toml."
    }

    $wranglerContent = Get-Content $wranglerPath -Raw -Encoding UTF8
    $updatedContent = [regex]::Replace(
        $wranglerContent,
        'database_id\s*=\s*"[^"]*"',
        "database_id = `"$dbId`""
    )
    if ($updatedContent -ne $wranglerContent) {
        Set-Content -Path $wranglerPath -Value $updatedContent -Encoding UTF8 -NoNewline
        Write-Host "Обновлён database_id в wrangler.toml: $dbId" -ForegroundColor Green
    }

    Write-Host "`n=== 3. Применение миграций D1 (--remote) ===" -ForegroundColor Cyan
    & npx wrangler d1 migrations apply coding_agent_db --remote
    if ($LASTEXITCODE -ne 0) { throw "Ошибка применения миграций D1." }

    Write-Host "`n=== 4. Настройка секретов Cloudflare Worker ===" -ForegroundColor Cyan
    Write-Host "Секреты вводятся напрямую в Cloudflare и не сохраняются в файлах." -ForegroundColor Yellow

    $genAnswer = Read-Host "Сгенерировать случайные TELEGRAM_WEBHOOK_SECRET и AGENT_CALLBACK_SECRET? (y/n)"
    if ($genAnswer -eq "y" -or $genAnswer -eq "Y") {
        $bytes1 = New-Object byte[] 32
        $bytes2 = New-Object byte[] 32
        [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes1)
        [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes2)
        $whSecret = ([System.BitConverter]::ToString($bytes1) -replace '-', '').ToLower()
        $cbSecret = ([System.BitConverter]::ToString($bytes2) -replace '-', '').ToLower()
        Write-Host "`nСохраните эти сгенерированные значения (они понадобятся для GitHub Actions и Webhook):" -ForegroundColor Magenta
        Write-Host "TELEGRAM_WEBHOOK_SECRET = $whSecret"
        Write-Host "AGENT_CALLBACK_SECRET   = $cbSecret`n"
    }

    $requiredSecrets = @(
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_WEBHOOK_SECRET",
        "TELEGRAM_OWNER_ID",
        "GITHUB_ACTIONS_DISPATCH_TOKEN",
        "AGENT_CALLBACK_SECRET"
    )
    foreach ($secName in $requiredSecrets) {
        $ans = Read-Host "Задать секрет $secName сейчас? (y/n)"
        if ($ans -eq "y" -or $ans -eq "Y") {
            & npx wrangler secret put $secName
        }
    }

    $optKey = Read-Host "Задать опциональный OPENROUTER_API_KEY в Worker для команды /chat? (y/n — можно также задать позже через /setkey в Telegram)"
    if ($optKey -eq "y" -or $optKey -eq "Y") {
        & npx wrangler secret put OPENROUTER_API_KEY
    }

    Write-Host "`n=== 5. Деплой Cloudflare Worker ===" -ForegroundColor Cyan
    $deployOut = & npm run deploy 2>&1 | Out-String
    Write-Host $deployOut
    if ($LASTEXITCODE -ne 0) { throw "Ошибка деплоя Worker." }

    if ($deployOut -match 'https://[A-Za-z0-9._-]+\.workers\.dev') {
        $workerUrl = $Matches[0]
        Write-Host "`nWorker URL: $workerUrl" -ForegroundColor Green
        Write-Host "Проверка /health:" -ForegroundColor Cyan
        try {
            $health = Invoke-RestMethod -Uri "$workerUrl/health" -Method Get
            $health | ConvertTo-Json -Depth 4
        } catch {
            Write-Host "Предупреждение: /health пока не ответил: $_" -ForegroundColor Yellow
        }
    }
} finally {
    Pop-Location
}

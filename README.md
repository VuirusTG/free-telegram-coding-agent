# Free Telegram Autonomous Coding Agent (0 ₽/мес)

Автономный coding agent, управляемый через Telegram со смартфона без домашнего компьютера и без постоянно работающего VPS. Вы отправляете задачу на русском языке, а агент изучает один заранее настроенный GitHub-репозиторий, строит план, вносит изменения в отдельной ветке, запускает тесты (до 3 попыток исправления) и открывает Pull Request.

> ⚠️ **Важно о бесплатной инфраструктуре:** проект спроектирован под **0 ₽/мес** и не подключает платные тарифы или fallback-модели. Бесплатные тарифы имеют суточные и минутные лимиты (см. раздел «Известные ограничения»). При исчерпании квоты система останавливает задачу со статусом `WAITING_FOR_QUOTA` и уведомляет вас в Telegram.

---

## 1. Архитектура

Подробная документация:
- [docs/architecture.md](docs/architecture.md) — схема компонентов, конечный автомат и аудит лимитов.
- [docs/threat-model.md](docs/threat-model.md) — модель угроз и меры защиты.

```
[Telegram на смартфоне]
        │  HTTPS Webhook (+ X-Telegram-Bot-Api-Secret-Token)
        ▼
[Cloudflare Worker (TypeScript)] ◄──► [Cloudflare D1 (SQLite)]
        │  workflow_dispatch / cancel (только Actions token)
        ▼
[GitHub Actions — Job 1: run_agent (Python)]
   • permissions: contents: read (НЕТ токена записи/PR!)
   • Очистка env перед запуском тестов
   • 11 ограниченных инструментов + <= 3 итераций FIXING
   • Выдаёт проверенный артефакт patch.diff + pr_metadata.json
        │
        ▼ (только если тесты PASSED)
[GitHub Actions — Job 2: publish_pr]
   • НЕ исполняет код целевого репозитория (core.hooksPath=/dev/null)
   • Владеет GITHUB_PR_TOKEN (Contents:write + PullRequests:write)
   • Пушит только agent/task-<id> и создаёт PR (без auto-merge)
        │  HMAC-SHA256 callback
        ▼
[Cloudflare Worker] ──► [Telegram: отчёт и ссылка на PR]
```

### Команды Telegram
- `/start` — приветствие и краткая инструкция
- `/help` — список всех команд
- `/task <описание>` — поставить новую задачу кодинга (в режиме `/mode code` — и обычный текст)
- `/chat <вопрос>` — пообщаться с выбранной моделью напрямую (с памятью текущего диалога в D1)
- `/clear` — очистить память диалога в чате (`/newchat`, `/forget`)
- `/mode [code|chat]` — переключить режим обычных текстовых сообщений (`code` или `chat`)
- `/provider [openrouter|anymodel|custom <url>]` — выбрать поставщика ИИ-API (едино или раздельно: `/provider coding ...` / `/provider chat ...`)
- `/model` / `/model <id>` / `/model coding <id>` / `/model chat <id>` — просмотр и выбор модели для кодинга и общения (сброс: `/model reset`)
- `/models` — список моделей активного поставщика (для OpenRouter — фильтр `:free`, для AnyModel — каталог доступных моделей)
- `/setkey [провайдер] <api_key>` — зашифровать (`AES-256-GCM`) и сохранить API-ключ для провайдера (`openrouter`, `anymodel`, `custom`) с автоудалением сообщения из чата (`reset` для удаления)
- `/status` — текущая активная задача, размер очереди и последние 5 задач
- `/logs [task_id]` — последние события и ошибки задачи
- `/cancel` — безопасная отмена текущей/ожидающей задачи без повреждения базовой ветки
- `/retry [task_id]` — повторный запуск задачи со статусом `FAILED` или `WAITING_FOR_QUOTA`
- `/usage` — счётчики запросов к OpenRouter, запусков GitHub Actions, повторов и времени
- `/repo [алиас|номер|название]` — список разрешённых репозиториев и переключение между ними (например `/repo rc` или `/repo airdrop`)

---

## 2. Структура проекта

```text
├── apps/
│   ├── telegram-worker/     # Cloudflare Worker (TypeScript)
│   └── coding-agent/        # Исполнитель задач (Python)
├── config/
│   └── agent-policy.json    # Политика инструментов, веток, защищённых путей и лимитов
├── migrations/
│   ├── 0001_init.sql        # Схема Cloudflare D1 с индексами и блокировкой параллельных задач
│   ├── 0002_bot_settings.sql # Таблица настроек моделей, режима и зашифрованного API-ключа
│   └── 0003_chat_memory.sql # История диалогов чата для контекстной памяти бота
├── .github/workflows/
│   ├── coding-agent.yml     # Изолированный запуск агента (Job 1) и публикация PR (Job 2)
│   └── ci.yml               # CI-проверка Worker и Python-тестов
├── scripts/
│   ├── setup-telegram-webhook.sh
│   └── setup-telegram-webhook.ps1
├── tests/
│   ├── worker/              # Vitest-тесты Worker + SQLite (D1 mock)
│   ├── agent/               # Pytest-тесты безопасности, OpenRouter и цикла агента
│   └── workflow/            # Проверка инвариантов безопасности workflow
├── docs/
│   ├── projects/
│   │   ├── rc.md            # Паспорт проекта «Бот по Клубу Романтики» (подгружается в кодинг-агента)
│   │   └── airdrop.md       # Паспорт проекта «Бот по эирдропу» (подгружается в кодинг-агента)
│   ├── architecture.md
│   └── threat-model.md
├── .env.example
└── README.md
```

---

## 3. Перечень секретов и где их создать

Первоначальную настройку удобно сделать **один раз в браузере** (или с любого устройства), после чего домашний компьютер больше не нужен.

### A. Telegram
1. **`TELEGRAM_BOT_TOKEN`** — откройте `@BotFather` в Telegram → `/newbot` → скопируйте токен бота.
2. **`TELEGRAM_OWNER_ID`** — узнайте ваш числовой Telegram User ID (например, через `@userinfobot` или поле `from.id` в `getUpdates`). Только этот ID сможет управлять ботом.
3. **`TELEGRAM_WEBHOOK_SECRET`** — случайная строка длиной 32–64 символа (`openssl rand -hex 32`).

### B. GitHub (раздельные минимально привилегированные токены)
Создайте в GitHub: **Settings → Developer settings → Personal access tokens → Fine-grained tokens** (с ограничением **Only select repositories** → ваш репозиторий):
1. **`GITHUB_ACTIONS_DISPATCH_TOKEN`** (для Cloudflare Worker):
   - Доступ: репозиторий, где находится `.github/workflows/coding-agent.yml`.
   - Права (Repository permissions): `Actions: Read and write` (и `Metadata: Read-only`). **НЕ давайте** этому токену `Contents: write` или `Pull requests: write`.
2. **`GITHUB_PR_TOKEN`** (только для Job 2 `publish_pr` в GitHub Actions):
   - Доступ: все разрешённые целевые репозитории (например, `romance-club-bot` и `airdrop-bot`).
   - Права (Repository permissions): `Contents: Read and write`, `Pull requests: Read and write`, `Metadata: Read-only`.
3. *(Опционально для приватных целевых репо)* **`GITHUB_READ_TOKEN`**:
   - Доступ: все разрешённые целевые репозитории.
   - Права: `Contents: Read-only`. (Если workflow и целевой код находятся в одном репозитории, достаточно встроенного `github.token` с `contents: read`).

### C. Взаимодействие GitHub Actions ↔ Cloudflare Worker
1. **`AGENT_CALLBACK_SECRET`** — случайная строка 64 символа (`openssl rand -hex 32`), одинаковая в Cloudflare Worker Secrets и в GitHub Actions Secrets. Используется для подписи HMAC-SHA256 всех внутренних callback-запросов.

### D. OpenRouter (бесплатная модель)
1. Зарегистрируйтесь на [openrouter.ai](https://openrouter.ai/) **без привязки банковской карты**.
2. Создайте API-ключ → сохраните как **`OPENROUTER_API_KEY`**.
3. Оставьте модель по умолчанию **`openrouter/free`** (автоматический маршрутизатор бесплатных моделей) или выберите конкретную модель с суффиксом `:free` (например, `qwen/qwen3-coder:free` или `meta-llama/llama-3.3-70b-instruct:free`, предварительно проверив актуальный каталог на openrouter.ai/models?max_price=0).

---

## 4. Пошаговое развёртывание

### Шаг 1. Подготовка репозиториев
1. Загрузите этот проект в ваш GitHub-репозиторий (например, `YOUR_USER/free-telegram-coding-agent`).
2. Выберите **один целевой репозиторий** (`GITHUB_OWNER/GITHUB_REPO`, базовая ветка `GITHUB_BASE_BRANCH`, например `main`), с которым будет работать агент.
   - *Совет:* на целевом репозитории включите **Branch protection rule** для `main` (запрет direct push, require pull request) — это дополнительная гарантия на уровне GitHub.

### Шаг 2. Создание Cloudflare D1 и деплой Worker
На Windows можно запустить интерактивный мастер настройки (он сам выполнит `wrangler login`, создаст D1-базу `coding_agent_db`, пропишет `database_id` в `wrangler.toml`, применит миграции, запросит секреты и задеплоит Worker):
```powershell
./scripts/setup-cloudflare.ps1
```

Или выполните вручную:
Установите зависимости Worker и выполните вход в Cloudflare (однократно):
```bash
cd apps/telegram-worker
npm ci
npx wrangler login
```

Создайте базу данных D1:
```bash
npx wrangler d1 create coding_agent_db
```
Скопируйте полученный `database_id` в `apps/telegram-worker/wrangler.toml` (поле `database_id = "..."`), а также заполните в `[vars]`:
- `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BASE_BRANCH`
- `ALLOWED_REPOS` — JSON-массив разрешённых репозиториев (по умолчанию уже настроен шаблон для «Бота по Клубу Романтики» (`rc`) и «Бота по эирдропу» (`airdrop`) — подставьте реальные `owner` и `repo`)
- `WORKFLOW_REPO_OWNER`, `WORKFLOW_REPO_NAME`, `WORKFLOW_FILE_NAME`, `WORKFLOW_REF`

Примените SQL-миграцию к удалённой D1-базе:
```bash
npx wrangler d1 migrations apply coding_agent_db --remote
```

Добавьте секреты в Cloudflare Worker (они **не попадают** в Git и исходный код):
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put TELEGRAM_OWNER_ID
npx wrangler secret put GITHUB_ACTIONS_DISPATCH_TOKEN
npx wrangler secret put AGENT_CALLBACK_SECRET
```

Задеплойте Worker:
```bash
npm run deploy
```
Запомните выданный URL Worker, например `https://free-telegram-coding-agent.<subdomain>.workers.dev` (`WORKER_BASE_URL`). Проверьте `GET /health`.

### Шаг 3. Настройка GitHub Actions (в репозитории агента)
Откройте в браузере GitHub-репозиторий с workflow: **Settings → Secrets and variables → Actions**.

Добавьте **Variables** (вкладка Variables):
- `GITHUB_OWNER` — владелец целевого репозитория по умолчанию
- `GITHUB_REPO` — имя целевого репозитория по умолчанию
- `GITHUB_BASE_BRANCH` — базовая ветка (например `main`)
- `ALLOWED_REPOS` — тот же JSON-массив разрешённых репозиториев, что и в `wrangler.toml` (workflow проверяет по нему каждый запуск до `checkout`)
- `WORKER_BASE_URL` — URL задеплоенного Cloudflare Worker (без завершающего `/`)
- `MODEL_ID` — `openrouter/free` (или другая `:free` модель)

Добавьте **Secrets** (вкладка Secrets):
- `OPENROUTER_API_KEY`
- `AGENT_CALLBACK_SECRET` (должен совпадать с секретом в Cloudflare Worker)
- `GITHUB_PR_TOKEN`
- *(при необходимости чтения другого приватного репо)* `GITHUB_READ_TOKEN`

### Шаг 4. Привязка Telegram Webhook
Выполните скрипт (в bash или PowerShell):
```bash
export TELEGRAM_BOT_TOKEN="..."
export TELEGRAM_WEBHOOK_SECRET="..."
export WORKER_BASE_URL="https://free-telegram-coding-agent.<subdomain>.workers.dev"
./scripts/setup-telegram-webhook.sh
```
Убедитесь, что `getWebhookInfo` вернул `"url"` без `last_error_message`.

---

## 5. Контроль квот и гарантированное отключение платного использования

Чтобы стоимость гарантированно оставалась **0 ₽/мес**:
1. **GitHub Actions:** откройте в GitHub **Settings → Billing and licensing → Spending limits** и установите лимит расходов на Actions = **\$0.00** (не привязывайте карту). При исчерпании бесплатных \$12/мес (~2 000 минут Linux для приватных репо) запуски просто остановятся, а агент переведёт задачу в `WAITING_FOR_QUOTA`. Для публичных репозиториев стандартные Linux runners бесплатны без лимита минут.
2. **Cloudflare Workers & D1:** оставайтесь на тарифе **Workers Free** (не активируйте Workers Paid). При превышении 100 000 req/день или 5M D1 rows read/день запросы отклоняются без списаний.
3. **OpenRouter:** не пополняйте баланс и не привязывайте карту / auto-top-up. Используйте только `openrouter/free` или модели с суффиксом `:free`. В Worker и агенте настроены внутренние предохранители: `OPENROUTER_DAILY_LIMIT=45`, `MAX_LLM_CALLS_PER_TASK=20`, `MAX_DAILY_WORKFLOW_RUNS=10`.
4. Регулярно проверяйте расход командой `/usage` в Telegram.

---

## 6. Чек-лист первого запуска со смартфона

1. Откройте вашего бота в Telegram и отправьте `/start`.
2. Отправьте `/repo` — убедитесь, что отображается именно ваш целевой `owner/repo` и базовая ветка.
3. Отправьте `/usage` — убедитесь, что лимиты и счётчики показывают `0 / 45` и `0 / 10`.
4. Отправьте тестовую простую задачу, например:
   `Добавь в README или тесты небольшое уточнение и проверь прохождение тестов`
5. Проверьте прогресс через `/status` и `/logs`.
6. Дождитесь сообщения `✅ Pull Request создан!` со ссылкой на PR и проверьте diff в GitHub со смартфона.
7. Проверьте работу отмены на тестовой задаче: отправьте `/task ...` и сразу `/cancel`.

---

## 7. Известные ограничения бесплатного режима

- **Лимит OpenRouter `:free` без депозита:** до **50 запросов в сутки** (сброс в 00:00 UTC) и **20 запросов в минуту** глобально на аккаунт; возможны временные ошибки `429` из-за перегрузки бесплатных провайдеров.
- **Сложные многофайловые задачи:** при лимите 20 запросов к модели на задачу и 50 запросов в сутки агент лучше всего подходит для небольших и средних задач (фикс бага, добавление функции + тесты, рефакторинг модуля).
- **Приватные репозитории GitHub:** ограничены ~2 000 минутами стандартного Linux runner'а в месяц (~80–100 запусков по 15–20 минут).
- **Холодный старт GitHub Actions:** от отправки сообщения в Telegram до старта runner'а обычно проходит 10–30 секунд.
- **Автослияние PR отключено:** человек всегда проверяет и мерджит Pull Request вручную.

---

## 8. Локальный запуск тестов

```bash
# Тесты Cloudflare Worker (TypeScript + SQLite D1 mock)
cd apps/telegram-worker
npm ci
npm run typecheck
npm test

# Тесты Python coding-agent и GitHub Actions workflow
cd ../..
PYTHONPATH=apps/coding-agent pytest tests/agent tests/workflow -v
```

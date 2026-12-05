# Архитектура системы: Free Telegram Autonomous Coding Agent

## 1. Обзор и принципы
Система позволяет пользователю управлять автономной разработкой в одном заранее настроенном GitHub-репозитории через Telegram со смартфона при целевой стоимости эксплуатации **0 ₽/мес**.

Ключевые архитектурные принципы:
- **Zero-VPS**: управляющий контур работает на Cloudflare Workers + Cloudflare D1 (serverless), а цикл анализа, правки и тестирования кода — в GitHub Actions.
- **Разделение контуров доверия**: Cloudflare Worker принимает команды и хранит состояние; Job 1 в GitHub Actions (`run_agent`) не имеет токена на запись/создание PR и очищает переменные окружения перед запуском тестов; Job 2 (`publish_pr`) не исполняет код целевого репозитория и только публикует проверенный патч.
- **Жёсткие лимиты бесплатных тарифов**: система считает запросы к OpenRouter и запуски GitHub Actions в D1 и при исчерпании квот безопасно переводит задачу в `WAITING_FOR_QUOTA`.
- **Single-repo & Base-branch protection**: целевой репозиторий задаётся только конфигурацией (`GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BASE_BRANCH`). Прямой push в базовую ветку и автослияние PR запрещены.

## 2. Схема архитектуры

```mermaid
flowchart LR
    User["Пользователь (Telegram на смартфоне)"] -->|HTTPS Webhook| CFW["Cloudflare Worker (TypeScript)"]
    CFW <-->|SQL / Состояние / Очередь| D1["Cloudflare D1 (SQLite)"]
    CFW -->|workflow_dispatch / cancel| GHA_API["GitHub Actions API"]
    GHA_API --> Job1["Job 1: run_agent (Python, permissions: contents:read)"]
    Job1 -->|HTTPS + HMAC Callback| CFW
    Job1 <-->|OpenAI-compatible :free| OR["OpenRouter API"]
    Job1 -->|Verified Patch Artifact| Job2["Job 2: publish_pr (No repo code execution)"]
    Job2 -->|Push feature branch + Create PR| GH_Repo["GitHub Target Repo"]
    Job2 -->|PR_CREATED / FAILED Callback| CFW
    CFW -->|sendMessage (chunked Russian RU)| User
```

## 3. Конечный автомат задачи (State Machine)

```mermaid
stateDiagram-v2
    [*] --> QUEUED: /task или текст
    QUEUED --> ANALYZING: Worker dispatch -> Job 1
    ANALYZING --> PLANNING: Структура и контекст изучены
    PLANNING --> IMPLEMENTING: План и критерии приёмки готовы
    IMPLEMENTING --> TESTING: Патчи применены в отдельной ветке
    TESTING --> REVIEWING: Все обязательные проверки пройдены
    TESTING --> FIXING: Ошибка тестов (iteration <= 3)
    FIXING --> TESTING: Исправление применено
    FIXING --> FAILED: Превышен лимит итераций (> 3)
    REVIEWING --> PR_CREATED: Job 2 создал Pull Request
    ANALYZING --> WAITING_FOR_QUOTA: Лимит OpenRouter / GHA
    PLANNING --> WAITING_FOR_QUOTA: Лимит OpenRouter / GHA
    IMPLEMENTING --> WAITING_FOR_QUOTA: Лимит OpenRouter / GHA
    FIXING --> WAITING_FOR_QUOTA: Лимит OpenRouter / GHA
    QUEUED --> CANCELLED: /cancel
    ANALYZING --> CANCELLED: /cancel
    PLANNING --> CANCELLED: /cancel
    IMPLEMENTING --> CANCELLED: /cancel
    TESTING --> CANCELLED: /cancel
    FIXING --> CANCELLED: /cancel
    REVIEWING --> CANCELLED: /cancel
    FAILED --> QUEUED: /retry
    WAITING_FOR_QUOTA --> QUEUED: /retry
```

## 4. Актуальные ограничения бесплатных тарифов (аудит)

| Сервис | Бесплатный тариф | Критические ограничения | Мера защиты в проекте |
|---|---|---|---|
| **Cloudflare Workers** | Free Plan | 100 000 запросов/день, **10 ms CPU time** на вызов (ожидание `fetch`/D1 не считается), до 50 subrequests, 128 MB RAM | Worker только валидирует webhook, пишет в D1 и вызывает `workflow_dispatch`; никаких длительных циклов в Worker |
| **Cloudflare D1** | Free Plan | 5 000 000 rows read/день (**считаются просканированные строки!**), 100 000 rows written/день, 500 MB на БД, до 50 SQL-запросов на вызов Worker | Все запросы покрыты индексами (`idx_tasks_status`, `idx_events_task`, `idx_updates_id`), пагинация логов |
| **GitHub Actions** | Free Plan | **Публичный репо**: стандартные Linux runners бесплатно без лимита минут. **Приватный репо**: \$12/мес кредита (~2 000 Linux минут/мес), 500 MB артефактов | Spending limit = **\$0**; жёсткий `timeout-minutes: 25` в workflow; счётчик `MAX_DAILY_WORKFLOW_RUNS` в D1 |
| **OpenRouter API** | Free models (`:free`) | **20 RPM** глобально на аккаунт; **50 RPD** (при < \$10 пополнений за всё время; 1 000 RPD только после покупки ≥ \$10). Сброс в 00:00 UTC. Возможны upstream 429 | Строгий режим 0 ₽: `OPENROUTER_DAILY_LIMIT=45`, `MAX_LLM_CALLS_PER_TASK=20`, без платных fallback, перевод в `WAITING_FOR_QUOTA` |

## 5. Структура проекта
- `apps/telegram-worker/` — Cloudflare Worker (TypeScript): webhook, авторизация, команды, D1-репозиторий, диспетчер GitHub Actions, внутренний callback API.
- `apps/coding-agent/` — Исполнитель задач (Python): конечный автомат, OpenRouter-клиент, 11 ограниченных инструментов, маскирование секретов, защита от prompt injection, публикатор PR.
- `migrations/` — SQL-миграции для Cloudflare D1.
- `.github/workflows/` — `coding-agent.yml` (разделённые `run_agent` и `publish_pr`) и `ci.yml` для тестирования самого проекта.
- `tests/` — Unit-, integration- и workflow-тесты (TypeScript + Python, полностью на моках).
- `docs/` — Архитектура, модель угроз и инструкции по развёртыванию.

# Паспорт проекта: Бот по эирдропу (`VuirusTG/airdrop-bot`)

> Этот файл автоматически подгружается автономным coding agent при работе над `VuirusTG/airdrop-bot`, чтобы экономить запросы к модели и не пересканировать репозиторий с нуля. Вы можете редактировать его прямо на GitHub.

## 1. Стек и зависимости
- **Язык / фреймворки:** Python 3.12+, `aiogram==3.30.0`, `FastAPI==0.116.1`, `uvicorn==0.35.0`
- **БД и планировщик:** `SQLAlchemy==2.0.36`, `aiosqlite`, `asyncpg`, `apscheduler==3.10.4`
- **ИИ и парсинг:** `google-genai==2.17.0`, `httpx==0.28.1`, `feedparser`, `beautifulsoup4`, `telethon`, `pillow`, `cryptography`
- **Тесты:** `python -m pytest` (директория `tests/`)

## 2. Структура проекта
- `config.py` — конфигурация (Telegram `BOT_TOKEN`, `ADMIN_USER_ID`, `PUBLISH_CHANNEL_ID`, ключи Groq/Gemini/OpenRouter/Cloudflare/X, настройки источников и фильтров)
- `bot/`:
  - `main.py` — запуск Telegram-бота (polling) и фонового планировщика сканирования
  - `keyboards.py` — inline-кнопки ревью (Approve / Rework / Delete / Regenerate image / Open in X)
  - `handlers/admin_review.py`, `handlers/series_review.py` — админ-команды (`/scan_now`, `/status`, `/channel_status`) и обработка ревью-карточек в ЛС
- `db/`:
  - `database.py`, `models.py` — SQLAlchemy-модели проектов, черновиков, публикаций, серий и версий
- `ingestion/`:
  - `sources.py`, `scheduler.py` — бесплатные RSS/AirdropAlert/X-зеркала и планировщик сканирования
- `services/`:
  - Провайдеры ИИ: `groq_client.py`, `groq_provider.py`, `gemini_client.py`, `openrouter_client.py`, `ai_editor_llm.py`, `ai_rework.py`
  - Конвейер и фильтрация: `pipeline.py`, `llm_filter.py`, `llm_draft.py`, `draft_content.py`, `fallback_content.py`, `editor_service.py`, `task_validator.py`, `version_manager.py`
  - Серии и изображения: `series_engine.py`, `series_editor.py`, `series_models.py`, `series_validator.py`, `series_version_manager.py`, `social_card.py`, `artwork_generator.py`, `cloudflare_image.py`, `image_rework.py`, `project_image.py`, `project_link.py`, `media.py`
  - Сервисность: `health.py`, `archive.py`
- `publishing/`:
  - `dispatcher.py`, `series_publisher.py`, `x.py`, `instagram.py` — публикация в Telegram-канал, X/Twitter и др.
- `web/`:
  - `app.py`, `static/{index.html,app.js,styles.css}` — веб-панель управления на FastAPI
- `scanner_job.py`, `seed_test_project.py`, `migrate_sqlite_to_postgres.py`

## 3. Тестирование и важные правила
- Запуск тестов: `python -m pytest`
- В `tests/` уже есть: `test_ai_editor_and_truncation_fixes.py`, `test_editor_full.py`, `test_editor_rework_fixes.py`, `test_editor_v2.py`, `test_phase2_draft_content.py`, `test_phase2_review_gate.py`, `test_series_e2e_verification.py`, `test_series_engine.py`, `test_telegram_e2e_flow.py`.
- Все сетевые вызовы (Groq/Gemini/OpenRouter/RSS/X/Telegram) в тестах должны быть замоканы.
- Нельзя допускать утечку приватного `source_url` в публичные черновики Telegram/X и нельзя разрешать публикацию без проверенного `project_link`.
- Не коммитьте `.db` файлы, `.env` и сгенерированные картинки в `images/generated/`.

# Паспорт проекта: Бот по Клубу Романтики (`VuirusTG/club_romance_bot`)

> Этот файл автоматически подгружается автономным coding agent при работе над `VuirusTG/club_romance_bot`, чтобы экономить запросы к модели и не пересканировать репозиторий с нуля. Вы можете редактировать его прямо на GitHub.

## 1. Стек и зависимости
- **Язык / фреймворк:** Python 3.12+, `aiogram>=3.30,<4`
- **БД и ORM:** `SQLAlchemy[asyncio]>=2.0.32`, `aiosqlite`, `asyncpg` (SQLite локально + PostgreSQL в продакшене)
- **Конфиг и парсинг:** `pydantic-settings`, `python-dotenv`, `aiohttp`, `lxml`, `Pillow`
- **Тесты:** `python -m pytest` (директория `tests/`)

## 2. Структура проекта
- `bot/main.py` — точка входа бота, регистрация роутеров, запуск polling/webhook и инициализация БД
- `bot/config.py` — настройки из `.env` (`BOT_TOKEN`, `ADMIN_IDS`, `DATABASE_URL`, `LOG_LEVEL` и др.)
- `bot/database/`:
  - `database.py` — async engine / session factory
  - `models.py` — ORM-модели (`users`, `stories`, `seasons`, `episodes`, `choices`, `parameters`, `characters`, `romance_routes`, `updates`, `favorites`, `subscriptions`, `progress`, `ratings`, `reports`, `achievements`, `user_achievements`)
  - `repositories/content.py` — CRUD и выборки по историям, сезонам, сериям, выборам, обновлениям
  - `repositories/social.py` — репозитории контент-движка / соцсетей
- `bot/handlers/`:
  - `start.py`, `common.py`, `settings.py` — `/start`, главное меню, настройки спойлеров и уведомлений
  - `stories.py` — навигация по историям, сезонам, сериям и фильтрация выборов
  - `characters.py`, `favorites.py`, `search.py`, `diamonds.py`, `updates.py` — персонажи, избранное, поиск, планировщик алмазов, новости/обновления игры
  - `admin.py`, `admin_content.py` — админ-панель и управление контент-движком
- `bot/keyboards/` — `main.py`, `stories.py`, `guides.py`, `diamonds.py`, `admin.py`
- `bot/services/`:
  - `search_service.py`, `recommendation_service.py`, `notification_service.py`, `diamond_planner.py`
  - `content_engine/` — AI-генерация постов (`ai_generator.py`, `scheduler.py`, `story_lore.py`, `publishers/{telegram,vk,instagram,threads}.py`)
- `bot/states/states.py`, `bot/utils/{formatting,guards,logger,pagination}.py`
- `migrations/schema.sql` — SQL-схема
- `scripts/` — импорт гайдов GamesIsArt (`import_gamesisart_guides.py`, `import_gamesisart_guides_sqlite.py`), очистка каталога (`catalog_cleanup.py`, `deduplicate_catalog.py`), `seed_data.py`, `preflight_check.py`, `backup_db.py`

## 3. Тестирование и важные правила
- Запуск тестов: `python -m pytest`
- В `tests/` уже есть: `test_imports.py`, `test_diamond_planner.py`, `test_catalog_deduplication.py`, `test_ui_pagination.py`, `test_ui_cleanup_and_filters.py`, `test_social_content_engine.py`, `test_ai_intelligence_and_images.py`, `test_bugfixes_search_photo_trends.py`, `test_deploy_compat.py`, `test_deployment_tools.py`, `test_topic_generator.py`.
- Для новых сервисов и планировщиков используйте async SQLAlchemy через существующие `database.py` и `repositories/`, добавляйте unit-тесты с временной SQLite-БД (`tmp_path`) и моками внешних HTTP-запросов (`aiohttp`).
- Не коммитьте `.db` файлы, `.env` и временные бэкапы.

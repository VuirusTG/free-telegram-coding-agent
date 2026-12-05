-- Migration 0002: Dynamic bot settings (model selection, input mode, encrypted API key).

CREATE TABLE IF NOT EXISTS bot_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

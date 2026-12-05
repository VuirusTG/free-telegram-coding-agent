-- Migration 0001: Initial schema for Free Telegram Autonomous Coding Agent
-- Designed with explicit indexes to minimize Cloudflare D1 rows-read billing.

CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (
        status IN (
            'QUEUED',
            'ANALYZING',
            'PLANNING',
            'IMPLEMENTING',
            'TESTING',
            'FIXING',
            'REVIEWING',
            'PR_CREATED',
            'FAILED',
            'CANCELLED',
            'WAITING_FOR_QUOTA'
        )
    ),
    repo_owner TEXT NOT NULL,
    repo_name TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    branch_name TEXT,
    pr_url TEXT,
    pr_number INTEGER,
    github_run_id TEXT,
    github_run_url TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    fix_iterations INTEGER NOT NULL DEFAULT 0,
    llm_requests INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    summary TEXT,
    singleton_guard INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
);

-- Enforces at most ONE active task running at a time across concurrent webhooks
CREATE UNIQUE INDEX IF NOT EXISTS idx_single_active_task
    ON tasks(singleton_guard)
    WHERE status IN ('ANALYZING', 'PLANNING', 'IMPLEMENTING', 'TESTING', 'FIXING', 'REVIEWING');

CREATE INDEX IF NOT EXISTS idx_tasks_status_created
    ON tasks(status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_tasks_created_desc
    ON tasks(created_at DESC);

CREATE TABLE IF NOT EXISTS task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    state TEXT,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_events_task_id
    ON task_events(task_id, id DESC);

CREATE TABLE IF NOT EXISTS processed_updates (
    update_id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_usage (
    usage_date TEXT PRIMARY KEY,
    workflow_runs INTEGER NOT NULL DEFAULT 0,
    llm_requests INTEGER NOT NULL DEFAULT 0,
    retries_count INTEGER NOT NULL DEFAULT 0,
    total_duration_sec INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

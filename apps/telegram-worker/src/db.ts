import {
  clearProviderApiKey,
  normalizeProviderId,
  resolveProviderApiKey,
  resolveProviderConfig,
  saveProviderApiKey,
} from "./providers";
import { maskSecrets } from "./security";
import type { BotSettings, DailyUsage, Env, InputMode, TaskEvent, TaskRecord, TaskState } from "./types";

export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export async function claimUpdateId(
  db: D1Database,
  updateId: number,
  chatId: string
): Promise<boolean> {
  const res = await db
    .prepare(
      "INSERT OR IGNORE INTO processed_updates (update_id, chat_id, received_at) VALUES (?, ?, ?)"
    )
    .bind(updateId, chatId, nowIso())
    .run();
  return (res.meta.changes ?? 0) === 1;
}

export async function createTask(
  db: D1Database,
  params: {
    taskId: string;
    prompt: string;
    repoOwner: string;
    repoName: string;
    baseBranch: string;
  },
  env?: Partial<Env>
): Promise<TaskRecord> {
  const ts = nowIso();
  const safePrompt = maskSecrets(params.prompt, env);
  await db
    .prepare(
      `INSERT INTO tasks (
        task_id, prompt, status, repo_owner, repo_name, base_branch,
        created_at, updated_at
      ) VALUES (?, ?, 'QUEUED', ?, ?, ?, ?, ?)`
    )
    .bind(
      params.taskId,
      safePrompt,
      params.repoOwner,
      params.repoName,
      params.baseBranch,
      ts,
      ts
    )
    .run();

  await addTaskEvent(db, params.taskId, "TASK_CREATED", "QUEUED", "Задача принята и поставлена в очередь.", env);
  const created = await getTaskById(db, params.taskId);
  if (!created) {
    throw new Error("Не удалось прочитать созданную задачу из D1");
  }
  return created;
}

export async function addTaskEvent(
  db: D1Database,
  taskId: string,
  eventType: string,
  state: TaskState | null,
  message: string,
  env?: Partial<Env>
): Promise<void> {
  const masked = maskSecrets(message, env).slice(0, 1500);
  await db
    .prepare(
      "INSERT INTO task_events (task_id, event_type, state, message, created_at) VALUES (?, ?, ?, ?, ?)"
    )
    .bind(taskId, eventType, state, masked, nowIso())
    .run();
}

export async function getTaskById(db: D1Database, taskId: string): Promise<TaskRecord | null> {
  const row = await db
    .prepare("SELECT * FROM tasks WHERE task_id = ?")
    .bind(taskId)
    .first<TaskRecord>();
  return row ?? null;
}

export async function getActiveTask(db: D1Database): Promise<TaskRecord | null> {
  const row = await db
    .prepare(
      `SELECT * FROM tasks
       WHERE status IN ('ANALYZING', 'PLANNING', 'IMPLEMENTING', 'TESTING', 'FIXING', 'REVIEWING')
       LIMIT 1`
    )
    .first<TaskRecord>();
  return row ?? null;
}

export async function getNextQueuedTask(db: D1Database): Promise<TaskRecord | null> {
  const row = await db
    .prepare("SELECT * FROM tasks WHERE status = 'QUEUED' ORDER BY created_at ASC, rowid ASC LIMIT 1")
    .first<TaskRecord>();
  return row ?? null;
}

export async function countQueuedTasks(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status = 'QUEUED'")
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
}

export async function getRecentTasks(db: D1Database, limit = 5): Promise<TaskRecord[]> {
  const res = await db
    .prepare("SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .bind(limit)
    .all<TaskRecord>();
  return res.results ?? [];
}

export async function getRecentTasksForRepo(
  db: D1Database,
  repoOwner: string,
  repoName: string,
  excludeTaskId?: string,
  limit = 5
): Promise<TaskRecord[]> {
  const res = await db
    .prepare(
      `SELECT * FROM tasks
       WHERE lower(repo_owner) = lower(?) AND lower(repo_name) = lower(?)
         AND (? = '' OR task_id != ?)
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .bind(repoOwner, repoName, excludeTaskId ?? "", excludeTaskId ?? "", limit)
    .all<TaskRecord>();
  return res.results ?? [];
}

export async function getTaskEvents(
  db: D1Database,
  taskId: string,
  limit = 20
): Promise<TaskEvent[]> {
  const res = await db
    .prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?")
    .bind(taskId, limit)
    .all<TaskEvent>();
  return res.results ?? [];
}

export async function tryClaimTaskForDispatch(
  db: D1Database,
  taskId: string
): Promise<{ claimed: true } | { claimed: false; reason: "busy" | "not_queued" }> {
  const ts = nowIso();
  try {
    const res = await db
      .prepare(
        `UPDATE tasks
         SET status = 'ANALYZING', started_at = COALESCE(started_at, ?), updated_at = ?, finished_at = NULL, error_message = NULL
         WHERE task_id = ? AND status = 'QUEUED'`
      )
      .bind(ts, ts, taskId)
      .run();
    if ((res.meta.changes ?? 0) === 1) {
      return { claimed: true };
    }
    return { claimed: false, reason: "not_queued" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes("unique") || msg.toLowerCase().includes("constraint")) {
      return { claimed: false, reason: "busy" };
    }
    throw err;
  }
}

export async function markDispatchFailed(
  db: D1Database,
  taskId: string,
  status: "FAILED" | "WAITING_FOR_QUOTA",
  errorMessage: string,
  env?: Partial<Env>
): Promise<void> {
  const ts = nowIso();
  const masked = maskSecrets(errorMessage, env).slice(0, 1000);
  await db
    .prepare(
      `UPDATE tasks
       SET status = ?, error_message = ?, updated_at = ?, finished_at = ?
       WHERE task_id = ?`
    )
    .bind(status, masked, ts, ts, taskId)
    .run();
  await addTaskEvent(db, taskId, "DISPATCH_ERROR", status, masked, env);
}

export async function registerWorkflowRun(
  db: D1Database,
  taskId: string,
  runId: string,
  runUrl?: string
): Promise<void> {
  const ts = nowIso();
  await db
    .prepare(
      "UPDATE tasks SET github_run_id = ?, github_run_url = COALESCE(?, github_run_url), updated_at = ? WHERE task_id = ?"
    )
    .bind(runId, runUrl ?? null, ts, taskId)
    .run();
  await addTaskEvent(
    db,
    taskId,
    "WORKFLOW_STARTED",
    null,
    `Запущен GitHub Actions run #${runId}${runUrl ? ` (${runUrl})` : ""}`
  );
}

export async function updateTaskProgress(
  db: D1Database,
  params: {
    taskId: string;
    state: TaskState;
    message: string;
    eventType: string;
    branchName?: string;
    fixIterations?: number;
    llmRequestsDelta?: number;
  },
  env?: Partial<Env>
): Promise<TaskRecord | null> {
  const existing = await getTaskById(db, params.taskId);
  if (!existing) return null;
  if (existing.status === "CANCELLED") {
    return existing;
  }

  const ts = nowIso();
  const delta = Math.max(0, params.llmRequestsDelta ?? 0);
  await db
    .prepare(
      `UPDATE tasks
       SET status = ?,
           branch_name = COALESCE(?, branch_name),
           fix_iterations = COALESCE(?, fix_iterations),
           llm_requests = llm_requests + ?,
           updated_at = ?
       WHERE task_id = ? AND status != 'CANCELLED'`
    )
    .bind(
      params.state,
      params.branchName ?? null,
      params.fixIterations ?? null,
      delta,
      ts,
      params.taskId
    )
    .run();

  if (delta > 0) {
    await incrementDailyLlmRequests(db, utcToday(), delta);
  }
  await addTaskEvent(db, params.taskId, params.eventType, params.state, params.message, env);
  return getTaskById(db, params.taskId);
}

export async function completeTask(
  db: D1Database,
  params: {
    taskId: string;
    status: "PR_CREATED" | "FAILED" | "CANCELLED" | "WAITING_FOR_QUOTA";
    summary?: string;
    errorMessage?: string;
    branchName?: string;
    prUrl?: string;
    prNumber?: number;
    fixIterations?: number;
    llmRequestsDelta?: number;
    durationSec?: number;
  },
  env?: Partial<Env>
): Promise<TaskRecord | null> {
  const existing = await getTaskById(db, params.taskId);
  if (!existing) return null;

  const finalStatus = existing.status === "CANCELLED" ? "CANCELLED" : params.status;
  const ts = nowIso();
  const delta = Math.max(0, params.llmRequestsDelta ?? 0);
  const safeSummary = params.summary ? maskSecrets(params.summary, env).slice(0, 2000) : null;
  const safeError = params.errorMessage ? maskSecrets(params.errorMessage, env).slice(0, 1500) : null;

  await db
    .prepare(
      `UPDATE tasks
       SET status = ?,
           summary = COALESCE(?, summary),
           error_message = COALESCE(?, error_message),
           branch_name = COALESCE(?, branch_name),
           pr_url = COALESCE(?, pr_url),
           pr_number = COALESCE(?, pr_number),
           fix_iterations = COALESCE(?, fix_iterations),
           llm_requests = llm_requests + ?,
           updated_at = ?,
           finished_at = ?
       WHERE task_id = ?`
    )
    .bind(
      finalStatus,
      safeSummary,
      safeError,
      params.branchName ?? null,
      params.prUrl ?? null,
      params.prNumber ?? null,
      params.fixIterations ?? null,
      delta,
      ts,
      ts,
      params.taskId
    )
    .run();

  const today = utcToday();
  if (delta > 0) {
    await incrementDailyLlmRequests(db, today, delta);
  }
  if (params.durationSec && params.durationSec > 0) {
    await incrementDailyDuration(db, today, Math.round(params.durationSec));
  }

  const eventMsg =
    finalStatus === "PR_CREATED"
      ? `Pull Request создан: ${params.prUrl ?? ""}`
      : safeError || safeSummary || `Задача завершена со статусом ${finalStatus}`;
  await addTaskEvent(db, params.taskId, "TASK_FINISHED", finalStatus, eventMsg, env);
  return getTaskById(db, params.taskId);
}

export async function cancelTaskInDb(db: D1Database, taskId: string): Promise<TaskRecord | null> {
  const ts = nowIso();
  await db
    .prepare(
      `UPDATE tasks
       SET status = 'CANCELLED', error_message = 'Отменено пользователем', updated_at = ?, finished_at = ?
       WHERE task_id = ? AND status NOT IN ('PR_CREATED', 'FAILED', 'CANCELLED')`
    )
    .bind(ts, ts, taskId)
    .run();
  await addTaskEvent(db, taskId, "TASK_CANCELLED", "CANCELLED", "Задача отменена пользователем через /cancel.");
  return getTaskById(db, taskId);
}

export async function requeueTaskForRetry(
  db: D1Database,
  taskId: string
): Promise<TaskRecord | null> {
  const ts = nowIso();
  const res = await db
    .prepare(
      `UPDATE tasks
       SET status = 'QUEUED',
           retry_count = retry_count + 1,
           fix_iterations = 0,
           error_message = NULL,
           finished_at = NULL,
           updated_at = ?
       WHERE task_id = ? AND status IN ('FAILED', 'WAITING_FOR_QUOTA')`
    )
    .bind(ts, taskId)
    .run();

  if ((res.meta.changes ?? 0) !== 1) {
    return null;
  }
  await incrementDailyRetries(db, utcToday());
  await addTaskEvent(db, taskId, "TASK_RETRIED", "QUEUED", "Задача повторно поставлена в очередь (/retry).");
  return getTaskById(db, taskId);
}

export async function getDailyUsage(db: D1Database, dateStr: string): Promise<DailyUsage | null> {
  const row = await db
    .prepare("SELECT * FROM daily_usage WHERE usage_date = ?")
    .bind(dateStr)
    .first<DailyUsage>();
  return row ?? null;
}

async function ensureDailyRow(db: D1Database, dateStr: string): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO daily_usage (usage_date, workflow_runs, llm_requests, retries_count, total_duration_sec, updated_at)
       VALUES (?, 0, 0, 0, 0, ?)`
    )
    .bind(dateStr, nowIso())
    .run();
}

export async function incrementDailyWorkflowRuns(db: D1Database, dateStr: string): Promise<void> {
  await ensureDailyRow(db, dateStr);
  await db
    .prepare(
      "UPDATE daily_usage SET workflow_runs = workflow_runs + 1, updated_at = ? WHERE usage_date = ?"
    )
    .bind(nowIso(), dateStr)
    .run();
}

export async function incrementDailyLlmRequests(
  db: D1Database,
  dateStr: string,
  delta: number
): Promise<void> {
  if (delta <= 0) return;
  await ensureDailyRow(db, dateStr);
  await db
    .prepare(
      "UPDATE daily_usage SET llm_requests = llm_requests + ?, updated_at = ? WHERE usage_date = ?"
    )
    .bind(delta, nowIso(), dateStr)
    .run();
}

export async function incrementDailyRetries(db: D1Database, dateStr: string): Promise<void> {
  await ensureDailyRow(db, dateStr);
  await db
    .prepare(
      "UPDATE daily_usage SET retries_count = retries_count + 1, updated_at = ? WHERE usage_date = ?"
    )
    .bind(nowIso(), dateStr)
    .run();
}

export async function incrementDailyDuration(
  db: D1Database,
  dateStr: string,
  durationSec: number
): Promise<void> {
  if (durationSec <= 0) return;
  await ensureDailyRow(db, dateStr);
  await db
    .prepare(
      "UPDATE daily_usage SET total_duration_sec = total_duration_sec + ?, updated_at = ? WHERE usage_date = ?"
    )
    .bind(durationSec, nowIso(), dateStr)
    .run();
}

export async function getTotalUsageStats(db: D1Database): Promise<{
  totalTasks: number;
  totalLlm: number;
  totalRuns: number;
  totalRetries: number;
  totalDurationSec: number;
}> {
  const tasksRow = await db
    .prepare("SELECT COUNT(*) AS cnt FROM tasks")
    .first<{ cnt: number }>();
  const usageRow = await db
    .prepare(
      `SELECT
         COALESCE(SUM(llm_requests), 0) AS llm,
         COALESCE(SUM(workflow_runs), 0) AS runs,
         COALESCE(SUM(retries_count), 0) AS retries,
         COALESCE(SUM(total_duration_sec), 0) AS dur
       FROM daily_usage`
    )
    .first<{ llm: number; runs: number; retries: number; dur: number }>();

  return {
    totalTasks: tasksRow?.cnt ?? 0,
    totalLlm: usageRow?.llm ?? 0,
    totalRuns: usageRow?.runs ?? 0,
    totalRetries: usageRow?.retries ?? 0,
    totalDurationSec: usageRow?.dur ?? 0,
  };
}

export async function getBotSetting(db: D1Database, key: string): Promise<string | null> {
  try {
    const row = await db
      .prepare("SELECT setting_value FROM bot_settings WHERE setting_key = ?")
      .bind(key)
      .first<{ setting_value: string }>();
    return row?.setting_value ?? null;
  } catch {
    return null;
  }
}

export async function setBotSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO bot_settings (setting_key, setting_value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
    )
    .bind(key, value, nowIso())
    .run();
}

export async function deleteBotSetting(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM bot_settings WHERE setting_key = ?").bind(key).run();
}

export async function getAllBotSettingsMap(db: D1Database): Promise<Record<string, string>> {
  try {
    const res = await db
      .prepare("SELECT setting_key, setting_value FROM bot_settings")
      .all<{ setting_key: string; setting_value: string }>();
    const map: Record<string, string> = {};
    for (const row of res.results ?? []) {
      map[row.setting_key] = row.setting_value;
    }
    return map;
  } catch {
    return {};
  }
}

export async function getBotSettings(db: D1Database, env: Env): Promise<BotSettings> {
  const map = await getAllBotSettingsMap(db);
  const codingProvider = normalizeProviderId(map.coding_provider ?? "") ?? "openrouter";
  const chatProvider = normalizeProviderId(map.chat_provider ?? "") ?? "openrouter";
  const customBaseUrl = map.custom_base_url?.trim() || null;

  const codingCfg = resolveProviderConfig(codingProvider, customBaseUrl, env);
  const chatCfg = resolveProviderConfig(chatProvider, customBaseUrl, env);

  const defaultCoding = codingCfg.defaultModel;
  const defaultChat = env.CHAT_MODEL_ID?.trim() || (chatProvider === codingProvider ? defaultCoding : chatCfg.defaultModel);
  const rawMode = map.input_mode;
  const inputMode: InputMode = rawMode === "chat" ? "chat" : "code";

  const activeKeyHint =
    map[`api_key_hint_${codingProvider}`] ??
    (codingProvider === "openrouter" ? map.openrouter_api_key_hint : undefined) ??
    null;
  const hasCustomApiKey = Boolean(
    map[`api_key_enc_${codingProvider}`] ??
      (codingProvider === "openrouter" ? map.openrouter_api_key_enc : undefined)
  );

  return {
    codingProvider,
    chatProvider,
    customBaseUrl,
    codingModelId: map.coding_model_id?.trim() || defaultCoding,
    chatModelId: map.chat_model_id?.trim() || defaultChat,
    inputMode,
    selectedRepoAlias: map.selected_repo_alias?.trim() || null,
    apiKeyHint: activeKeyHint,
    hasCustomApiKey,
  };
}

export async function saveEncryptedApiKey(
  db: D1Database,
  env: Env,
  plainApiKey: string
): Promise<string> {
  return saveProviderApiKey(db, env, "openrouter", plainApiKey);
}

export async function clearEncryptedApiKey(db: D1Database): Promise<void> {
  await clearProviderApiKey(db, "openrouter");
}

export async function resolveOpenRouterApiKey(
  db: D1Database,
  env: Env
): Promise<{ apiKey: string | null; source: "telegram" | "env" | "none" }> {
  const res = await resolveProviderApiKey(db, env, "openrouter");
  return { apiKey: res.apiKey, source: res.source };
}

export interface ChatMemoryMessage {
  role: "user" | "assistant";
  content: string;
}

export async function getRecentChatMessages(
  db: D1Database,
  chatId: string,
  limit = 12
): Promise<ChatMemoryMessage[]> {
  try {
    const res = await db
      .prepare(
        "SELECT role, content FROM chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?"
      )
      .bind(chatId, limit)
      .all<ChatMemoryMessage>();
    return (res.results ?? []).slice().reverse();
  } catch {
    return [];
  }
}

export async function appendChatExchange(
  db: D1Database,
  chatId: string,
  userContent: string,
  assistantContent: string,
  meta: { provider: string; modelId: string },
  env?: Partial<Env>
): Promise<void> {
  try {
    const ts = nowIso();
    const safeUser = maskSecrets(userContent, env).slice(0, 3000);
    const safeAssistant = maskSecrets(assistantContent, env).slice(0, 3500);
    await db
      .prepare(
        "INSERT INTO chat_messages (chat_id, role, content, provider, model_id, created_at) VALUES (?, 'user', ?, ?, ?, ?)"
      )
      .bind(chatId, safeUser, meta.provider, meta.modelId, ts)
      .run();
    await db
      .prepare(
        "INSERT INTO chat_messages (chat_id, role, content, provider, model_id, created_at) VALUES (?, 'assistant', ?, ?, ?, ?)"
      )
      .bind(chatId, safeAssistant, meta.provider, meta.modelId, ts)
      .run();
    // Keep only the latest 50 messages per chat to minimize D1 storage
    await db
      .prepare(
        `DELETE FROM chat_messages
         WHERE chat_id = ?
           AND id NOT IN (SELECT id FROM chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT 50)`
      )
      .bind(chatId, chatId)
      .run();
  } catch {
    // Do not fail chat reply if migration hasn't been applied yet
  }
}

export async function clearChatHistory(db: D1Database, chatId: string): Promise<number> {
  try {
    const res = await db
      .prepare("DELETE FROM chat_messages WHERE chat_id = ?")
      .bind(chatId)
      .run();
    return res.meta.changes ?? 0;
  } catch {
    return 0;
  }
}

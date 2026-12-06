export const TASK_STATES = [
  "QUEUED",
  "ANALYZING",
  "PLANNING",
  "IMPLEMENTING",
  "TESTING",
  "FIXING",
  "REVIEWING",
  "PR_CREATED",
  "FAILED",
  "CANCELLED",
  "WAITING_FOR_QUOTA",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const ACTIVE_TASK_STATES: ReadonlySet<TaskState> = new Set([
  "ANALYZING",
  "PLANNING",
  "IMPLEMENTING",
  "TESTING",
  "FIXING",
  "REVIEWING",
]);

export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set([
  "PR_CREATED",
  "FAILED",
  "CANCELLED",
]);

export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_OWNER_ID: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BASE_BRANCH: string;
  ALLOWED_REPOS?: string;
  WORKFLOW_REPO_OWNER: string;
  WORKFLOW_REPO_NAME: string;
  WORKFLOW_FILE_NAME: string;
  WORKFLOW_REF: string;
  GITHUB_ACTIONS_DISPATCH_TOKEN: string;
  AGENT_CALLBACK_SECRET: string;
  OPENROUTER_API_KEY?: string;
  ANYMODEL_API_KEY?: string;
  MODEL_ID?: string;
  CHAT_MODEL_ID?: string;
  OPENROUTER_DAILY_LIMIT?: string;
  PROVIDER_DAILY_LIMIT?: string;
  MAX_DAILY_WORKFLOW_RUNS?: string;
  MAX_QUEUE_SIZE?: string;
  MAX_FIX_ITERATIONS?: string;
  MAX_LLM_CALLS_PER_TASK?: string;
  MAX_TASK_DURATION_SEC?: string;
}

export interface TaskRecord {
  task_id: string;
  prompt: string;
  status: TaskState;
  repo_owner: string;
  repo_name: string;
  base_branch: string;
  branch_name: string | null;
  pr_url: string | null;
  pr_number: number | null;
  github_run_id: string | null;
  github_run_url: string | null;
  retry_count: number;
  fix_iterations: number;
  llm_requests: number;
  error_message: string | null;
  summary: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface TaskEvent {
  id: number;
  task_id: string;
  event_type: string;
  state: TaskState | null;
  message: string;
  created_at: string;
}

export interface DailyUsage {
  usage_date: string;
  workflow_runs: number;
  llm_requests: number;
  retries_count: number;
  total_duration_sec: number;
  updated_at: string;
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface RegisterRunPayload {
  task_id: string;
  github_run_id: string;
  github_run_url?: string;
}

export interface ProgressPayload {
  task_id: string;
  state: TaskState;
  message: string;
  event_type?: string;
  branch_name?: string;
  fix_iterations?: number;
  llm_requests_delta?: number;
  notify_user?: boolean;
}

export interface CompletePayload {
  task_id: string;
  status: "PR_CREATED" | "FAILED" | "CANCELLED" | "WAITING_FOR_QUOTA";
  summary?: string;
  error_message?: string;
  branch_name?: string;
  pr_url?: string;
  pr_number?: number;
  fix_iterations?: number;
  llm_requests_delta?: number;
  duration_sec?: number;
}

export type InputMode = "code" | "chat";

export interface AllowedRepo {
  alias: string;
  name: string;
  owner: string;
  repo: string;
  baseBranch: string;
  keywords?: string[];
}

export interface BotSettings {
  codingProvider: "openrouter" | "anymodel" | "custom";
  chatProvider: "openrouter" | "anymodel" | "custom";
  customBaseUrl: string | null;
  codingModelId: string;
  chatModelId: string;
  inputMode: InputMode;
  selectedRepoAlias: string | null;
  apiKeyHint: string | null;
  hasCustomApiKey: boolean;
}

export type FetchLike = typeof fetch;

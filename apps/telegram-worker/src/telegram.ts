import { maskSecrets } from "./security";
import type { DailyUsage, Env, FetchLike, TaskEvent, TaskRecord, TaskState } from "./types";

const TELEGRAM_SAFE_CHUNK_SIZE = 3900;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function splitTelegramMessage(text: string, maxLen: number = TELEGRAM_SAFE_CHUNK_SIZE): string[] {
  if (!text) return [""];
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  const lines = text.split("\n");
  let current = "";

  const pushCurrent = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }
  };

  for (const line of lines) {
    if (line.length > maxLen) {
      pushCurrent();
      let offset = 0;
      while (offset < line.length) {
        let end = Math.min(offset + maxLen, line.length);
        if (end < line.length) {
          const prevCode = line.charCodeAt(end - 1);
          if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
            end -= 1;
          }
        }
        chunks.push(line.slice(offset, end));
        offset = end;
      }
      continue;
    }

    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length > maxLen) {
      pushCurrent();
      current = line;
    } else {
      current = candidate;
    }
  }
  pushCurrent();
  return chunks.length > 0 ? chunks : [""];
}

export interface InlineKeyboardMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

export async function sendTelegramMessage(
  env: Env,
  chatId: string | number,
  text: string,
  options: { parseMode?: "HTML" | null; replyMarkup?: InlineKeyboardMarkup; fetcher?: FetchLike } = {}
): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  }
  const fetcher = options.fetcher ?? fetch;
  const parseMode = options.parseMode === undefined ? "HTML" : options.parseMode;
  const masked = maskSecrets(text, env);
  const chunks = splitTelegramMessage(masked, TELEGRAM_SAFE_CHUNK_SIZE);
  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  for (let idx = 0; idx < chunks.length; idx += 1) {
    const chunk = chunks[idx] ?? "";
    const isLast = idx === chunks.length - 1;
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text: chunk,
      disable_web_page_preview: true,
    };
    if (parseMode) {
      body.parse_mode = parseMode;
    }
    if (isLast && options.replyMarkup) {
      body.reply_markup = options.replyMarkup;
    }

    let sent = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetcher(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (response.ok) {
        sent = true;
        break;
      }

      if (response.status === 400 && parseMode) {
        // Fallback to plain text if HTML tags were malformed or split across chunk boundaries
        const plainResp = await fetcher(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: chunk.replace(/<\/?(b|i|code|pre|a)[^>]*>/g, ""),
            disable_web_page_preview: true,
          }),
        });
        if (plainResp.ok) {
          sent = true;
          break;
        }
      }

      if (response.status === 429 || response.status >= 500) {
        const retryHeader = response.headers.get("Retry-After");
        const delayMs = retryHeader ? Math.min(Number(retryHeader) * 1000, 3000) : 400 * (attempt + 1);
        await new Promise((resolve) => setTimeout(resolve, Number.isFinite(delayMs) ? delayMs : 400));
        continue;
      }
      break;
    }

    if (!sent) {
      console.error("Failed to send Telegram chunk");
    }
  }
}

export async function deleteTelegramMessage(
  env: Env,
  chatId: string | number,
  messageId: number,
  fetcher: FetchLike = fetch
): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return false;
  try {
    const resp = await fetcher(`https://api.telegram.org/bot${token}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function answerCallbackQuery(
  env: Env,
  callbackQueryId: string,
  text?: string,
  fetcher: FetchLike = fetch
): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token || !callbackQueryId) return false;
  try {
    const resp = await fetcher(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: text ? maskSecrets(text, env).slice(0, 180) : undefined,
      }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export function translateState(state: TaskState): string {
  const labels: Record<TaskState, string> = {
    QUEUED: "🕒 В очереди",
    ANALYZING: "🔍 Анализ репозитория",
    PLANNING: "📝 Планирование",
    IMPLEMENTING: "🛠 Внесение изменений",
    TESTING: "🧪 Запуск проверок",
    FIXING: "🔧 Исправление ошибок",
    REVIEWING: "🔎 Проверка diff и безопасности",
    PR_CREATED: "✅ Pull Request создан",
    FAILED: "❌ Завершена с ошибкой",
    CANCELLED: "🛑 Отменена",
    WAITING_FOR_QUOTA: "⏳ Ожидает квоту",
  };
  return labels[state] ?? state;
}

export function formatHelpMessage(env: Env): string {
  const repo = `${escapeHtml(env.GITHUB_OWNER)}/${escapeHtml(env.GITHUB_REPO)}`;
  return [
    "<b>🤖 Автономный coding agent (0 ₽/мес)</b>",
    `Целевой репозиторий: <code>${repo}</code> (ветка <code>${escapeHtml(env.GITHUB_BASE_BRANCH)}</code>)`,
    "",
    "<b>Доступные команды:</b>",
    "• /task &lt;описание&gt; — поставить новую задачу кодинга",
    "• /chat &lt;вопрос&gt; — задать вопрос модели общения (с памятью диалога)",
    "• /clear — очистить память текущего диалога в чате",
    "• /mode [code|chat] — переключить режим обычных текстовых сообщений",
    "• /provider — выбрать поставщика ИИ (<code>openrouter</code>, <code>anymodel</code>, <code>custom</code>)",
    "• /model — посмотреть/выбрать модель для кодинга и общения",
    "• /models — список доступных моделей активного поставщика",
    "• /setkey [провайдер] &lt;ключ&gt; — установить или сбросить API-ключ",
    "• /status — статус текущей и последних задач",
    "• /logs [task_id] — последние события и ошибки",
    "• /cancel — безопасно остановить активную или ожидающую задачу",
    "• /retry [task_id] — перезапустить задачу после ошибки или ожидания квоты",
    "• /usage — статистика запросов к модели, запусков и времени выполнения",
    "• /repo [алиас|номер] — список и выбор разрешённого репозитория",
    "• /help — эта справка",
    "",
    "⚠️ Бесплатные тарифы имеют жёсткие лимиты (OpenRouter free: 50 запросов/сутки, 20 RPM; приватные GitHub Actions: 2000 мин/мес). При исчерпании квоты задача ставится на паузу без платных списаний.",
  ].join("\n");
}

export function formatTaskLine(task: TaskRecord): string {
  const shortPrompt = task.prompt.length > 70 ? `${task.prompt.slice(0, 67)}...` : task.prompt;
  const parts = [
    `<b>${escapeHtml(task.task_id)}</b> — ${translateState(task.status)}`,
    `Репозиторий: <code>${escapeHtml(task.repo_owner)}/${escapeHtml(task.repo_name)}</code> (<code>${escapeHtml(task.base_branch)}</code>)`,
    `Задача: ${escapeHtml(shortPrompt)}`,
    `Итераций исправления: ${task.fix_iterations} | Запросов LLM: ${task.llm_requests} | Повторов: ${task.retry_count}`,
  ];
  if (task.branch_name) {
    parts.push(`Ветка: <code>${escapeHtml(task.branch_name)}</code>`);
  }
  if (task.pr_url) {
    parts.push(`PR: ${escapeHtml(task.pr_url)}`);
  }
  if (task.error_message) {
    parts.push(`Ошибка: <code>${escapeHtml(task.error_message.slice(0, 220))}</code>`);
  }
  return parts.join("\n");
}

export function formatLogsMessage(task: TaskRecord, events: TaskEvent[]): string {
  const header = [
    `<b>📋 Логи задачи ${escapeHtml(task.task_id)}</b>`,
    `Статус: ${translateState(task.status)}`,
    task.github_run_url ? `Run: ${escapeHtml(task.github_run_url)}` : null,
    "",
  ]
    .filter((v): v is string => v !== null)
    .join("\n");

  if (events.length === 0) {
    return `${header}Событий пока нет.`;
  }

  const lines = events
    .slice()
    .reverse()
    .map((ev) => {
      const ts = ev.created_at.replace("T", " ").slice(0, 19);
      const st = ev.state ? `[${ev.state}] ` : "";
      return `• <code>${escapeHtml(ts)}</code> ${escapeHtml(st)}${escapeHtml(ev.message)}`;
    });

  return `${header}${lines.join("\n")}`;
}

export function formatUsageMessage(
  usage: DailyUsage | null,
  totals: { totalTasks: number; totalLlm: number; totalRuns: number; totalRetries: number; totalDurationSec: number },
  limits: {
    openrouterDaily: number;
    maxDailyRuns: number;
    codingModelId: string;
    chatModelId: string;
    codingProvider?: string;
    chatProvider?: string;
  }
): string {
  const todayRuns = usage?.workflow_runs ?? 0;
  const todayLlm = usage?.llm_requests ?? 0;
  const todayRetries = usage?.retries_count ?? 0;
  const todayDuration = usage?.total_duration_sec ?? 0;

  return [
    "<b>📊 Статистика использования</b>",
    `Кодинг: <code>${escapeHtml(limits.codingProvider || "openrouter")}</code> / <code>${escapeHtml(limits.codingModelId)}</code>`,
    `Общение: <code>${escapeHtml(limits.chatProvider || "openrouter")}</code> / <code>${escapeHtml(limits.chatModelId)}</code>`,
    "",
    "<b>Сегодня (UTC):</b>",
    `• Запросов к модели: <b>${todayLlm}</b> / ${limits.openrouterDaily}`,
    `• Запусков GitHub Actions: <b>${todayRuns}</b> / ${limits.maxDailyRuns}`,
    `• Повторных попыток (/retry): <b>${todayRetries}</b>`,
    `• Время выполнения агента: <b>${todayDuration} сек</b>`,
    "",
    "<b>За всё время (D1):</b>",
    `• Задач: <b>${totals.totalTasks}</b>`,
    `• Запросов к модели: <b>${totals.totalLlm}</b>`,
    `• Запусков workflow: <b>${totals.totalRuns}</b>`,
    `• Повторов: <b>${totals.totalRetries}</b>`,
    `• Суммарное время: <b>${totals.totalDurationSec} сек</b>`,
  ].join("\n");
}

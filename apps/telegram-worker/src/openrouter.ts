import {
  appendChatExchange,
  getBotSettings,
  getDailyUsage,
  getRecentChatMessages,
  getRecentTasksForRepo,
  incrementDailyLlmRequests,
  utcToday,
  type ChatMemoryMessage,
} from "./db";
import { PROJECT_CHAT_SUMMARIES } from "./project-guides";
import { resolveProviderApiKey, resolveProviderConfig, type ProviderId } from "./providers";
import { getActiveRepo } from "./repos";
import { getIntLimit, maskSecrets } from "./security";
import type { Env, FetchLike } from "./types";

export interface OpenRouterChatResult {
  ok: boolean;
  reply?: string;
  modelId?: string;
  providerName?: string;
  quotaExceeded?: boolean;
  error?: string;
}

export interface FreeModelInfo {
  id: string;
  name: string;
  contextLength: number | null;
}

export function getProviderDailyLimit(env: Env, providerId: ProviderId): number {
  if (providerId === "openrouter") {
    return getIntLimit(env.OPENROUTER_DAILY_LIMIT, 45);
  }
  return getIntLimit(env.PROVIDER_DAILY_LIMIT, 300);
}

function buildBoundedHistory(history: ChatMemoryMessage[], maxChars = 12000): ChatMemoryMessage[] {
  const trimmed = history.slice();
  let total = trimmed.reduce((acc, m) => acc + m.content.length, 0);
  while (trimmed.length > 2 && total > maxChars) {
    const removed = trimmed.shift();
    total -= removed?.content.length ?? 0;
  }
  return trimmed;
}

export async function sendOpenRouterChat(
  env: Env,
  prompt: string,
  fetcher: FetchLike = fetch,
  chatId?: string | number
): Promise<OpenRouterChatResult> {
  const [settings, activeRepoRes] = await Promise.all([
    getBotSettings(env.DB, env),
    getActiveRepo(env.DB, env),
  ]);
  const providerCfg = resolveProviderConfig(settings.chatProvider, settings.customBaseUrl, env);

  const today = utcToday();
  const usage = await getDailyUsage(env.DB, today);
  const maxLlm = getProviderDailyLimit(env, providerCfg.id);
  if ((usage?.llm_requests ?? 0) >= maxLlm) {
    return {
      ok: false,
      quotaExceeded: true,
      error: `Достигнут суточный лимит запросов (${usage?.llm_requests ?? 0}/${maxLlm}). Попробуйте после 00:00 UTC.`,
    };
  }

  const keyInfo = await resolveProviderApiKey(env.DB, env, providerCfg.id);
  if (!keyInfo.apiKey) {
    return {
      ok: false,
      error: `API-ключ для ${providerCfg.displayName} не настроен. Установите его командой /setkey ${providerCfg.id} <ключ>.`,
    };
  }

  const modelId = settings.chatModelId;
  const extraSecrets = [keyInfo.apiKey];
  const endpoint = `${providerCfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const chatKey = chatId !== undefined ? String(chatId) : "default";
  const [rawHistory, recentRepoTasks] = await Promise.all([
    getRecentChatMessages(env.DB, chatKey, 12),
    getRecentTasksForRepo(env.DB, activeRepoRes.active.owner, activeRepoRes.active.repo, "", 3),
  ]);
  const history = buildBoundedHistory(rawHistory, 12000);

  const projectBrief = PROJECT_CHAT_SUMMARIES[activeRepoRes.active.alias] ?? "";
  const tasksBrief =
    recentRepoTasks.length > 0
      ? "Недавние задачи по этому проекту: " +
        recentRepoTasks
          .map(
            (t) =>
              `[${t.task_id}: ${t.status} — ${maskSecrets(t.prompt, env, extraSecrets).slice(0, 120)}${t.pr_url ? `, PR: ${t.pr_url}` : ""}]`
          )
          .join("; ")
      : "";

  const systemPrompt = [
    "Ты полезный senior software engineer. Отвечай кратко, точно и по-русски.",
    "У тебя есть память текущего диалога в чате — опирайся на предыдущие сообщения пользователя и свои ответы.",
    "Никогда не выдумывай выполненные изменения в репозитории: код изменяется только через задачи /task (режим /mode code).",
    `Текущий активный проект в боте: ${activeRepoRes.active.name} (${activeRepoRes.active.owner}/${activeRepoRes.active.repo}, ветка ${activeRepoRes.active.baseBranch}).`,
    projectBrief ? `Паспорт проекта: ${projectBrief}` : "",
    tasksBrief,
  ]
    .filter(Boolean)
    .join(" ");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${keyInfo.apiKey}`,
        "Content-Type": "application/json",
      };
      if (providerCfg.id === "openrouter") {
        headers["HTTP-Referer"] = "https://github.com/free-telegram-coding-agent";
        headers["X-Title"] = "Free Telegram Coding Agent";
      }

      const resp = await fetcher(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: "system", content: systemPrompt },
            ...history.map((m) => ({ role: m.role, content: m.content })),
            { role: "user", content: prompt },
          ],
          temperature: 0.3,
        }),
      });

      if (resp.ok) {
        const data = (await resp.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          error?: unknown;
        };
        if (data.error) {
          return {
            ok: false,
            error: `Ошибка ${providerCfg.displayName}: ${maskSecrets(String(data.error), env, extraSecrets)}`,
          };
        }
        const content = data.choices?.[0]?.message?.content?.trim() ?? "";
        if (!content) {
          return { ok: false, error: "Модель вернула пустой ответ." };
        }
        const safeReply = maskSecrets(content, env, extraSecrets);
        await Promise.all([
          incrementDailyLlmRequests(env.DB, today, 1),
          appendChatExchange(
            env.DB,
            chatKey,
            prompt,
            safeReply,
            { provider: providerCfg.id, modelId },
            env
          ),
        ]);
        return {
          ok: true,
          modelId,
          providerName: providerCfg.displayName,
          reply: safeReply,
        };
      }

      const bodySafe = maskSecrets(await resp.text(), env, extraSecrets).slice(0, 350);
      if (resp.status === 429) {
        return {
          ok: false,
          quotaExceeded: true,
          error: `Превышен лимит запросов ${providerCfg.displayName} (HTTP 429): ${bodySafe}`,
        };
      }
      if (resp.status === 401 || resp.status === 402 || resp.status === 403) {
        return {
          ok: false,
          quotaExceeded: resp.status === 402,
          error: `Ключ ${providerCfg.displayName} отклонён или исчерпан лимит (HTTP ${resp.status}): ${bodySafe}`,
        };
      }
      if (resp.status === 404) {
        return {
          ok: false,
          error: `Модель ${modelId} недоступна у ${providerCfg.displayName} (HTTP 404). Выберите другую через /models и /model.`,
        };
      }
      if (resp.status >= 500 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return {
        ok: false,
        error: `Ошибка провайдера ${providerCfg.displayName} (HTTP ${resp.status}): ${bodySafe}`,
      };
    } catch (err) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `Сетевая ошибка при обращении к ${providerCfg.displayName}: ${maskSecrets(msg, env, extraSecrets)}`,
      };
    }
  }

  return { ok: false, error: `Не удалось получить ответ от ${providerCfg.displayName}.` };
}

export async function fetchProviderModels(
  env: Env,
  providerOverride?: ProviderId,
  fetcher: FetchLike = fetch
): Promise<
  | { ok: true; providerName: string; filterFree: boolean; models: FreeModelInfo[] }
  | { ok: false; error: string }
> {
  const settings = await getBotSettings(env.DB, env);
  const targetProvider = providerOverride ?? settings.chatProvider;
  const providerCfg = resolveProviderConfig(targetProvider, settings.customBaseUrl, env);
  const keyInfo = await resolveProviderApiKey(env.DB, env, providerCfg.id);

  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "free-telegram-coding-agent",
  };
  if (keyInfo.apiKey) {
    headers.Authorization = `Bearer ${keyInfo.apiKey}`;
  }
  const extraSecrets = keyInfo.apiKey ? [keyInfo.apiKey] : [];
  const modelsUrl = `${providerCfg.baseUrl.replace(/\/+$/, "")}/models`;

  try {
    const resp = await fetcher(modelsUrl, { method: "GET", headers });
    if (!resp.ok) {
      const hint =
        resp.status === 401 && !keyInfo.apiKey
          ? ` (сначала задайте ключ командой /setkey ${providerCfg.id} <ключ>)`
          : "";
      return {
        ok: false,
        error: `Не удалось получить каталог ${providerCfg.displayName} (HTTP ${resp.status})${hint}`,
      };
    }
    const json = (await resp.json()) as {
      data?: Array<{
        id?: string;
        name?: string;
        context_length?: number;
        pricing?: { prompt?: string; completion?: string };
      }>;
    };
    const items = json.data ?? [];
    const models: FreeModelInfo[] = [];
    for (const item of items) {
      if (!item.id) continue;
      if (providerCfg.filterFreeInCatalog) {
        const isZeroPriced =
          item.pricing?.prompt === "0" && item.pricing?.completion === "0";
        if (!(item.id === "openrouter/free" || item.id.endsWith(":free") || isZeroPriced)) {
          continue;
        }
      }
      models.push({
        id: item.id,
        name: item.name || item.id,
        contextLength: typeof item.context_length === "number" ? item.context_length : null,
      });
    }
    models.sort((a, b) => {
      if (a.id === "openrouter/free") return -1;
      if (b.id === "openrouter/free") return 1;
      return a.id.localeCompare(b.id);
    });
    return {
      ok: true,
      providerName: providerCfg.displayName,
      filterFree: providerCfg.filterFreeInCatalog,
      models: models.slice(0, 25),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Ошибка загрузки списка моделей (${providerCfg.displayName}): ${maskSecrets(msg, env, extraSecrets)}`,
    };
  }
}

export async function fetchOpenRouterFreeModels(
  env: Env,
  fetcher: FetchLike = fetch
): Promise<{ ok: true; models: FreeModelInfo[] } | { ok: false; error: string }> {
  const res = await fetchProviderModels(env, "openrouter", fetcher);
  if (!res.ok) return res;
  return { ok: true, models: res.models };
}

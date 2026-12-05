import { getBotSettings, getDailyUsage, incrementDailyLlmRequests, resolveOpenRouterApiKey, utcToday } from "./db";
import { getIntLimit, maskSecrets } from "./security";
import type { Env, FetchLike } from "./types";

export interface OpenRouterChatResult {
  ok: boolean;
  reply?: string;
  modelId?: string;
  quotaExceeded?: boolean;
  error?: string;
}

export interface FreeModelInfo {
  id: string;
  name: string;
  contextLength: number | null;
}

export async function sendOpenRouterChat(
  env: Env,
  prompt: string,
  fetcher: FetchLike = fetch
): Promise<OpenRouterChatResult> {
  const today = utcToday();
  const usage = await getDailyUsage(env.DB, today);
  const maxLlm = getIntLimit(env.OPENROUTER_DAILY_LIMIT, 45);
  if ((usage?.llm_requests ?? 0) >= maxLlm) {
    return {
      ok: false,
      quotaExceeded: true,
      error: `Достигнут суточный лимит запросов OpenRouter (${usage?.llm_requests ?? 0}/${maxLlm}). Попробуйте после 00:00 UTC.`,
    };
  }

  const keyInfo = await resolveOpenRouterApiKey(env.DB, env);
  if (!keyInfo.apiKey) {
    return {
      ok: false,
      error: "API-ключ OpenRouter не настроен. Установите его командой /setkey <ключ> или через секрет Worker OPENROUTER_API_KEY.",
    };
  }

  const settings = await getBotSettings(env.DB, env);
  const modelId = settings.chatModelId;
  const extraSecrets = [keyInfo.apiKey];

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const resp = await fetcher("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${keyInfo.apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://github.com/free-telegram-coding-agent",
          "X-Title": "Free Telegram Coding Agent",
        },
        body: JSON.stringify({
          model: modelId,
          messages: [
            {
              role: "system",
              content:
                "Ты полезный senior software engineer. Отвечай кратко, точно и по-русски. Никогда не выдумывай выполненные действия.",
            },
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
            error: `Ошибка OpenRouter: ${maskSecrets(String(data.error), env, extraSecrets)}`,
          };
        }
        const content = data.choices?.[0]?.message?.content?.trim() ?? "";
        if (!content) {
          return { ok: false, error: "Модель вернула пустой ответ." };
        }
        await incrementDailyLlmRequests(env.DB, today, 1);
        return {
          ok: true,
          modelId,
          reply: maskSecrets(content, env, extraSecrets),
        };
      }

      const bodySafe = maskSecrets(await resp.text(), env, extraSecrets).slice(0, 350);
      if (resp.status === 429) {
        return {
          ok: false,
          quotaExceeded: true,
          error: `Превышен лимит запросов OpenRouter (HTTP 429): ${bodySafe}`,
        };
      }
      if (resp.status === 401 || resp.status === 402 || resp.status === 403) {
        return {
          ok: false,
          quotaExceeded: resp.status === 402,
          error: `Ключ OpenRouter отклонён или исчерпан лимит (HTTP ${resp.status}): ${bodySafe}`,
        };
      }
      if (resp.status === 404) {
        return {
          ok: false,
          error: `Модель ${modelId} недоступна (HTTP 404). Выберите другую через /model.`,
        };
      }
      if (resp.status >= 500 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return {
        ok: false,
        error: `Ошибка провайдера OpenRouter (HTTP ${resp.status}): ${bodySafe}`,
      };
    } catch (err) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `Сетевая ошибка при обращении к OpenRouter: ${maskSecrets(msg, env, extraSecrets)}`,
      };
    }
  }

  return { ok: false, error: "Не удалось получить ответ от OpenRouter." };
}

export async function fetchOpenRouterFreeModels(
  env: Env,
  fetcher: FetchLike = fetch
): Promise<{ ok: true; models: FreeModelInfo[] } | { ok: false; error: string }> {
  const keyInfo = await resolveOpenRouterApiKey(env.DB, env);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (keyInfo.apiKey) {
    headers.Authorization = `Bearer ${keyInfo.apiKey}`;
  }
  const extraSecrets = keyInfo.apiKey ? [keyInfo.apiKey] : [];

  try {
    const resp = await fetcher("https://openrouter.ai/api/v1/models", { method: "GET", headers });
    if (!resp.ok) {
      return {
        ok: false,
        error: `Не удалось получить каталог OpenRouter (HTTP ${resp.status})`,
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
    const freeModels: FreeModelInfo[] = [];
    for (const item of items) {
      if (!item.id) continue;
      const isZeroPriced =
        item.pricing?.prompt === "0" && item.pricing?.completion === "0";
      if (item.id === "openrouter/free" || item.id.endsWith(":free") || isZeroPriced) {
        freeModels.push({
          id: item.id,
          name: item.name || item.id,
          contextLength: typeof item.context_length === "number" ? item.context_length : null,
        });
      }
    }
    freeModels.sort((a, b) => {
      if (a.id === "openrouter/free") return -1;
      if (b.id === "openrouter/free") return 1;
      return a.id.localeCompare(b.id);
    });
    return { ok: true, models: freeModels.slice(0, 20) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Ошибка загрузки списка моделей: ${maskSecrets(msg, env, extraSecrets)}`,
    };
  }
}

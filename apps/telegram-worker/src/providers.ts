import { deleteBotSetting, getAllBotSettingsMap, setBotSetting } from "./db";
import { decryptSecret, encryptSecret, formatApiKeyHint } from "./security";
import type { Env } from "./types";

export type ProviderId = "openrouter" | "anymodel" | "custom";

export interface ModelPreset {
  key: string;
  id: string;
  label: string;
  description: string;
  aliases: string[];
}

export const FREE_CODING_PRESETS: readonly ModelPreset[] = [
  {
    key: "auto",
    id: "openrouter/free",
    label: "OpenRouter Auto (:free)",
    description: "Автоматический выбор рабочей бесплатной модели",
    aliases: ["auto", "free", "router"],
  },
  {
    key: "qwen3",
    id: "qwen/qwen3-coder:free",
    label: "Qwen3 Coder (:free)",
    description: "Лучший выбор для генерации и правки кода",
    aliases: ["qwen3", "qwen3-coder", "qwen-coder"],
  },
  {
    key: "qwen25",
    id: "qwen/qwen-2.5-coder-32b-instruct:free",
    label: "Qwen2.5 Coder 32B (:free)",
    description: "Проверенная модель для генерации и правки кода",
    aliases: ["qwen25", "qwen2.5", "qwen-2.5", "32b"],
  },
  {
    key: "r1",
    id: "deepseek/deepseek-r1:free",
    label: "DeepSeek R1 (:free)",
    description: "Сложный дебаг, архитектура и пошаговый reasoning",
    aliases: ["r1", "deepseek-r1"],
  },
  {
    key: "v3",
    id: "deepseek/deepseek-chat-v3-0324:free",
    label: "DeepSeek V3 / Chat (:free)",
    description: "Универсальный кодинг, объяснения, рефакторинг",
    aliases: ["v3", "deepseek-v3", "deepseek-chat"],
  },
  {
    key: "glm45",
    id: "z-ai/glm-4.5-air:free",
    label: "GLM-4.5 Air (:free)",
    description: "Хорошо подходит для агентных задач и tool use",
    aliases: ["glm", "glm45", "glm-4.5", "glm-4.5-air"],
  },
  {
    key: "gptoss",
    id: "openai/gpt-oss-120b:free",
    label: "GPT-OSS-120B (:free)",
    description: "Сильный универсал (может быть медленнее)",
    aliases: ["gptoss", "gpt-oss", "120b"],
  },
  {
    key: "llama33",
    id: "meta-llama/llama-3.3-70b-instruct:free",
    label: "Llama 3.3 70B (:free)",
    description: "Надёжный запасной вариант",
    aliases: ["llama", "llama33", "llama-3.3", "70b"],
  },
  {
    key: "mistral",
    id: "mistralai/mistral-small-3.1-24b-instruct:free",
    label: "Mistral Small 3.1 24B (:free)",
    description: "Быстрая модель для простых задач",
    aliases: ["mistral", "mistral-small", "24b"],
  },
];

export function findModelPreset(input: string): ModelPreset | null {
  const clean = input.trim().toLowerCase();
  if (!clean) return null;
  if (/^\d+$/.test(clean)) {
    const idx = Number.parseInt(clean, 10) - 1;
    if (idx >= 0 && idx < FREE_CODING_PRESETS.length) {
      return FREE_CODING_PRESETS[idx] ?? null;
    }
  }
  return (
    FREE_CODING_PRESETS.find(
      (p) =>
        p.key.toLowerCase() === clean ||
        p.id.toLowerCase() === clean ||
        p.aliases.some((a) => a.toLowerCase() === clean)
    ) ?? null
  );
}

export function resolveModelInput(input: string): string {
  const preset = findModelPreset(input);
  return preset ? preset.id : input.trim();
}

export interface ProviderConfig {
  id: ProviderId;
  displayName: string;
  baseUrl: string;
  defaultModel: string;
  filterFreeInCatalog: boolean;
}

export const BUILTIN_PROVIDERS: Record<"openrouter" | "anymodel", ProviderConfig> = {
  openrouter: {
    id: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openrouter/free",
    filterFreeInCatalog: true,
  },
  anymodel: {
    id: "anymodel",
    displayName: "AnyModel (anymodel.org)",
    baseUrl: "https://anymodel.org/v1",
    defaultModel: "openai/gpt-4o-mini",
    filterFreeInCatalog: false,
  },
};

export function isValidCustomBaseUrl(rawUrl: string): { ok: true; normalized: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Некорректный URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Разрешён только протокол https://." };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { ok: false, error: "Локальные и приватные адреса запрещены." };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, normalized: `${parsed.origin}${cleanPath}` };
}

export function normalizeProviderId(input: string): ProviderId | null {
  const clean = input.trim().toLowerCase();
  if (clean === "openrouter" || clean === "or") return "openrouter";
  if (clean === "anymodel" || clean === "am" || clean === "anymodel.org") return "anymodel";
  if (clean === "custom") return "custom";
  return null;
}

export function resolveProviderConfig(
  providerId: ProviderId,
  customBaseUrl: string | null,
  env: Env
): ProviderConfig {
  if (providerId === "anymodel") {
    return BUILTIN_PROVIDERS.anymodel;
  }
  if (providerId === "custom" && customBaseUrl) {
    return {
      id: "custom",
      displayName: `Custom (${customBaseUrl})`,
      baseUrl: customBaseUrl,
      defaultModel: env.MODEL_ID?.trim() || "gpt-4o-mini",
      filterFreeInCatalog: false,
    };
  }
  return {
    ...BUILTIN_PROVIDERS.openrouter,
    defaultModel: env.MODEL_ID?.trim() || BUILTIN_PROVIDERS.openrouter.defaultModel,
  };
}

export async function saveProviderApiKey(
  db: D1Database,
  env: Env,
  providerId: ProviderId,
  plainKey: string
): Promise<string> {
  const encrypted = await encryptSecret(plainKey.trim(), env.AGENT_CALLBACK_SECRET);
  const hint = formatApiKeyHint(plainKey.trim());
  await setBotSetting(db, `api_key_enc_${providerId}`, encrypted);
  await setBotSetting(db, `api_key_hint_${providerId}`, hint);
  if (providerId === "openrouter") {
    await setBotSetting(db, "openrouter_api_key_enc", encrypted);
    await setBotSetting(db, "openrouter_api_key_hint", hint);
  }
  return hint;
}

export async function clearProviderApiKey(db: D1Database, providerId: ProviderId): Promise<void> {
  await deleteBotSetting(db, `api_key_enc_${providerId}`);
  await deleteBotSetting(db, `api_key_hint_${providerId}`);
  if (providerId === "openrouter") {
    await deleteBotSetting(db, "openrouter_api_key_enc");
    await deleteBotSetting(db, "openrouter_api_key_hint");
  }
}

export async function resolveProviderApiKey(
  db: D1Database,
  env: Env,
  providerId: ProviderId
): Promise<{ apiKey: string | null; hint: string | null; source: "telegram" | "env" | "none" }> {
  const map = await getAllBotSettingsMap(db);
  const encKey =
    map[`api_key_enc_${providerId}`] ??
    (providerId === "openrouter" ? map.openrouter_api_key_enc : undefined);
  const hint =
    map[`api_key_hint_${providerId}`] ??
    (providerId === "openrouter" ? map.openrouter_api_key_hint : undefined) ??
    null;

  if (encKey && env.AGENT_CALLBACK_SECRET?.trim()) {
    try {
      const decrypted = await decryptSecret(encKey, env.AGENT_CALLBACK_SECRET);
      if (decrypted.trim()) {
        return { apiKey: decrypted.trim(), hint, source: "telegram" };
      }
    } catch {
      // Fallback to env secret below
    }
  }

  if (providerId === "openrouter" && env.OPENROUTER_API_KEY?.trim()) {
    return {
      apiKey: env.OPENROUTER_API_KEY.trim(),
      hint: formatApiKeyHint(env.OPENROUTER_API_KEY.trim()),
      source: "env",
    };
  }

  if (providerId === "anymodel" && env.ANYMODEL_API_KEY?.trim()) {
    return {
      apiKey: env.ANYMODEL_API_KEY.trim(),
      hint: formatApiKeyHint(env.ANYMODEL_API_KEY.trim()),
      source: "env",
    };
  }

  return { apiKey: null, hint, source: "none" };
}

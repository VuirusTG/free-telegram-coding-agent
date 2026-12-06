import { deleteBotSetting, getAllBotSettingsMap, setBotSetting } from "./db";
import { decryptSecret, encryptSecret, formatApiKeyHint } from "./security";
import type { Env } from "./types";

export type ProviderId = "openrouter" | "anymodel" | "custom";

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

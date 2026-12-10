import type { Env } from "./types";

const encoder = new TextEncoder();

export function timingSafeEqual(a: string, b: string): boolean {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < bytesA.length ? (bytesA[i] ?? 0) : 0;
    const cb = i < bytesB.length ? (bytesB[i] ?? 0) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0 && bytesA.length > 0;
}

export function verifyTelegramWebhook(request: Request, env: Env): boolean {
  const expected = env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  if (!expected) {
    return false;
  }
  const actual = request.headers.get("X-Telegram-Bot-Api-Secret-Token")?.trim() ?? "";
  if (!actual) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

export function isAuthorizedOwner(userId: number | undefined, env: Env): boolean {
  if (userId === undefined || !Number.isInteger(userId) || userId <= 0) {
    return false;
  }
  const ownerId = env.TELEGRAM_OWNER_ID?.trim() ?? "";
  if (!ownerId || !/^\d+$/.test(ownerId)) {
    return false;
  }
  return timingSafeEqual(String(userId), ownerId);
}

export async function signAgentPayload(
  secret: string,
  timestampSec: string,
  rawBody: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${timestampSec}.${rawBody}`)
  );
  return Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyAgentCallbackSignature(
  request: Request,
  rawBody: string,
  env: Env,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const secret = env.AGENT_CALLBACK_SECRET?.trim() ?? "";
  if (!secret) {
    return false;
  }
  const timestamp = request.headers.get("X-Agent-Timestamp")?.trim() ?? "";
  const signature = request.headers.get("X-Agent-Signature")?.trim().toLowerCase() ?? "";
  if (!/^\d+$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) {
    return false;
  }
  const ts = Number(timestamp);
  if (Math.abs(nowSec - ts) > 300) {
    return false;
  }
  const expected = await signAgentPayload(secret, timestamp, rawBody);
  return timingSafeEqual(signature, expected);
}

export function maskSecrets(
  input: string,
  env?: Partial<Env>,
  extraSecrets: string[] = []
): string {
  if (!input) {
    return "";
  }
  let masked = input;
  const knownSecrets = [
    env?.TELEGRAM_BOT_TOKEN,
    env?.TELEGRAM_WEBHOOK_SECRET,
    env?.GITHUB_ACTIONS_DISPATCH_TOKEN,
    env?.AGENT_CALLBACK_SECRET,
    env?.OPENROUTER_API_KEY,
    env?.ANYMODEL_API_KEY,
    ...extraSecrets,
  ].filter((v): v is string => typeof v === "string" && v.trim().length >= 6);

  for (const secret of knownSecrets) {
    masked = masked.split(secret).join("[REDACTED]");
  }

  const patterns: RegExp[] = [
    /ghp_[A-Za-z0-9]{20,}/g,
    /github_pat_[A-Za-z0-9_]{20,}/g,
    /gho_[A-Za-z0-9]{20,}/g,
    /ghs_[A-Za-z0-9]{20,}/g,
    /sk-or-v1-[A-Za-z0-9]{20,}/g,
    /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g,
    /am_[A-Za-z0-9_-]{16,}/g,
    /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g,
    /Bearer\s+[A-Za-z0-9._-]{16,}/gi,
    /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
  ];

  for (const pattern of patterns) {
    masked = masked.replace(pattern, "[REDACTED]");
  }
  return masked;
}

export function getIntLimit(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isValidModelId(modelId: string): boolean {
  return /^[A-Za-z0-9._:/-]{3,120}$/.test(modelId.trim());
}

export function isFreeModelId(modelId: string): boolean {
  const clean = modelId.trim();
  return clean === "openrouter/free" || clean.endsWith(":free");
}

export function formatApiKeyHint(apiKey: string): string {
  const clean = apiKey.trim();
  if (clean.length <= 8) return "••••";
  const prefix = clean.startsWith("sk-or-v1-") ? "sk-or-v1-" : clean.slice(0, 4);
  return `${prefix}••••${clean.slice(-4)}`;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(secretMaterial: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`coding-agent-settings:${secretMaterial}`));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(plaintext: string, secretMaterial: string): Promise<string> {
  if (!secretMaterial.trim()) {
    throw new Error("AGENT_CALLBACK_SECRET необходим для шифрования API-ключа.");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(secretMaterial);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext)
  );
  return `${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`;
}

export async function decryptSecret(encoded: string, secretMaterial: string): Promise<string> {
  if (!secretMaterial.trim()) {
    throw new Error("AGENT_CALLBACK_SECRET необходим для расшифровки API-ключа.");
  }
  const parts = encoded.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Некорректный формат зашифрованного ключа.");
  }
  const iv = fromBase64(parts[0]);
  const ciphertext = fromBase64(parts[1]);
  const key = await deriveAesKey(secretMaterial);
  const plainBuffer = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return new TextDecoder().decode(plainBuffer);
}

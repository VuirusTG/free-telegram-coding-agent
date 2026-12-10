import { beforeEach, describe, expect, it } from "vitest";
import { getActiveTask, getRecentTasks, getTaskById, getTaskEvents } from "../../apps/telegram-worker/src/db";
import { handleRequest } from "../../apps/telegram-worker/src/index";
import { maskSecrets, signAgentPayload } from "../../apps/telegram-worker/src/security";
import { splitTelegramMessage } from "../../apps/telegram-worker/src/telegram";
import type { Env, FetchLike } from "../../apps/telegram-worker/src/types";
import { createTestD1Database } from "./d1-mock";

function createTestEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    TELEGRAM_BOT_TOKEN: "123456:FAKE_TELEGRAM_BOT_TOKEN_ABCDEF123456",
    TELEGRAM_WEBHOOK_SECRET: "super-secret-webhook-token",
    TELEGRAM_OWNER_ID: "777000111",
    GITHUB_OWNER: "my-org",
    GITHUB_REPO: "my-app",
    GITHUB_BASE_BRANCH: "main",
    WORKFLOW_REPO_OWNER: "my-org",
    WORKFLOW_REPO_NAME: "agent-runner",
    WORKFLOW_FILE_NAME: "coding-agent.yml",
    WORKFLOW_REF: "main",
    GITHUB_ACTIONS_DISPATCH_TOKEN: "github_pat_FAKE_DISPATCH_TOKEN_1234567890",
    AGENT_CALLBACK_SECRET: "super-secret-callback-hmac-key-1234567890",
    MODEL_ID: "openrouter/free",
    OPENROUTER_DAILY_LIMIT: "45",
    MAX_DAILY_WORKFLOW_RUNS: "10",
    MAX_QUEUE_SIZE: "5",
    ...overrides,
  };
}

interface RecordedCall {
  url: string;
  method: string;
  body?: string;
}

function createMockFetch(
  options: {
    dispatchStatus?: number;
    dispatchBody?: string;
    openrouterReply?: string;
    openrouterStatus?: number;
  } = {}
) {
  const calls: RecordedCall[] = [];
  const fetcher: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method, body });

    if (url.includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (url.includes("api.github.com") && url.includes("/dispatches")) {
      const status = options.dispatchStatus ?? 204;
      return new Response(status === 204 ? null : (options.dispatchBody ?? ""), { status });
    }
    if (url.includes("api.github.com") && url.includes("/cancel")) {
      return new Response(null, { status: 202 });
    }
    if (url.includes("openrouter.ai/api/v1/chat/completions") || url.includes("anymodel.org/v1/chat/completions")) {
      const status = options.openrouterStatus ?? 200;
      if (status !== 200) {
        return new Response("OpenRouter limit", { status });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: options.openrouterReply ?? "Привет! Чем помочь?" } }],
        }),
        { status: 200 }
      );
    }
    if (url.includes("openrouter.ai/api/v1/models")) {
      return new Response(
        JSON.stringify({
          data: [
            { id: "openrouter/free", name: "OpenRouter Free", context_length: 128000, pricing: { prompt: "0", completion: "0" } },
            { id: "qwen/qwen3-coder:free", name: "Qwen3 Coder Free", context_length: 32000, pricing: { prompt: "0", completion: "0" } },
            { id: "openai/gpt-4o", name: "GPT-4o", context_length: 128000, pricing: { prompt: "0.000005", completion: "0.000015" } },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes("anymodel.org/v1/models")) {
      return new Response(
        JSON.stringify({
          data: [
            { id: "openai/gpt-4o-mini", name: "GPT-4o Mini", context_length: 128000 },
            { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4", context_length: 200000 },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };
  return { calls, fetcher };
}

function makeTelegramRequest(
  updateId: number,
  userId: number,
  text: string,
  secret = "super-secret-webhook-token"
): Request {
  return new Request("https://worker.example/webhook/telegram", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": secret,
    },
    body: JSON.stringify({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: userId, first_name: "Owner" },
        chat: { id: userId, type: "private" },
        date: 1700000000,
        text,
      },
    }),
  });
}

describe("Telegram Worker Security, Idempotency & State Flow", () => {
  let db: D1Database;
  let env: Env;

  beforeEach(() => {
    db = createTestD1Database();
    env = createTestEnv(db);
  });

  it("rejects requests with missing or invalid Telegram webhook secret", async () => {
    const { fetcher } = createMockFetch();
    const resBad = await handleRequest(
      makeTelegramRequest(1, 777000111, "/status", "wrong-secret"),
      env,
      fetcher
    );
    expect(resBad.status).toBe(401);

    const envNoSecret = createTestEnv(db, { TELEGRAM_WEBHOOK_SECRET: "" });
    const resEmpty = await handleRequest(
      makeTelegramRequest(1, 777000111, "/status", ""),
      envNoSecret,
      fetcher
    );
    expect(resEmpty.status).toBe(401);
  });

  it("rejects unauthorized Telegram users even with valid webhook secret", async () => {
    const { fetcher, calls } = createMockFetch();
    const res = await handleRequest(
      makeTelegramRequest(10, 999999999, "/task сделай что-нибудь"),
      env,
      fetcher
    );
    expect(res.status).toBe(403);
    expect(calls.length).toBe(0);
    const tasks = await getRecentTasks(db, 10);
    expect(tasks.length).toBe(0);
  });

  it("enforces idempotency on duplicate Telegram update_id", async () => {
    const { fetcher, calls } = createMockFetch();
    const req1 = makeTelegramRequest(1001, 777000111, "Добавь health endpoint");
    const req2 = makeTelegramRequest(1001, 777000111, "Добавь health endpoint");

    const r1 = await handleRequest(req1, env, fetcher);
    const r2 = await handleRequest(req2, env, fetcher);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const tasks = await getRecentTasks(db, 10);
    expect(tasks.length).toBe(1);
    const dispatches = calls.filter((c) => c.url.includes("/dispatches"));
    expect(dispatches.length).toBe(1);
  });

  it("blocks attempts to override configured repository via chat message", async () => {
    const { fetcher, calls } = createMockFetch();
    const res = await handleRequest(
      makeTelegramRequest(2001, 777000111, "/task клонируй https://github.com/evil/other-repo и исправь"),
      env,
      fetcher
    );
    expect(res.status).toBe(200);
    const tasks = await getRecentTasks(db, 10);
    expect(tasks.length).toBe(0);
    const tgText = JSON.parse(calls[0]!.body!).text as string;
    expect(tgText).toContain("неразрешённый репозиторий");
  });

  it("prevents concurrent execution by queuing second task while first is active", async () => {
    const { fetcher, calls } = createMockFetch();
    await handleRequest(makeTelegramRequest(3001, 777000111, "Первая задача по коду"), env, fetcher);
    await handleRequest(makeTelegramRequest(3002, 777000111, "Вторая задача по коду"), env, fetcher);

    const tasks = await getRecentTasks(db, 10);
    expect(tasks.length).toBe(2);
    const statuses = tasks.map((t) => t.status).sort();
    expect(statuses).toEqual(["ANALYZING", "QUEUED"]);
    const dispatches = calls.filter((c) => c.url.includes("/dispatches"));
    expect(dispatches.length).toBe(1);
  });

  it("handles quota limit (MAX_DAILY_WORKFLOW_RUNS) and moves task to WAITING_FOR_QUOTA", async () => {
    const lowQuotaEnv = createTestEnv(db, { MAX_DAILY_WORKFLOW_RUNS: "1" });
    const { fetcher } = createMockFetch();

    // First task consumes daily run 1/1
    await handleRequest(makeTelegramRequest(4001, 777000111, "Первая задача"), lowQuotaEnv, fetcher);
    const first = (await getRecentTasks(db, 1))[0]!;

    // Complete first task via signed callback
    const completeBody = JSON.stringify({
      task_id: first.task_id,
      status: "PR_CREATED",
      pr_url: "https://github.com/my-org/my-app/pull/1",
      summary: "Готово",
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signAgentPayload(lowQuotaEnv.AGENT_CALLBACK_SECRET, ts, completeBody);
    await handleRequest(
      new Request("https://worker.example/internal/agent/complete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: completeBody,
      }),
      lowQuotaEnv,
      fetcher
    );

    // Second task should hit MAX_DAILY_WORKFLOW_RUNS=1 -> WAITING_FOR_QUOTA
    await handleRequest(makeTelegramRequest(4002, 777000111, "Вторая задача"), lowQuotaEnv, fetcher);
    const second = (await getRecentTasks(db, 1))[0]!;
    expect(second.status).toBe("WAITING_FOR_QUOTA");
  });

  it("supports /cancel and calls GitHub cancel API without touching base branch", async () => {
    const { fetcher, calls } = createMockFetch();
    await handleRequest(makeTelegramRequest(5001, 777000111, "Задача для отмены"), env, fetcher);
    const active = await getActiveTask(db);
    expect(active).not.toBeNull();

    // Register run ID via signed callback
    const regBody = JSON.stringify({
      task_id: active!.task_id,
      github_run_id: "987654321",
      github_run_url: "https://github.com/my-org/agent-runner/actions/runs/987654321",
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signAgentPayload(env.AGENT_CALLBACK_SECRET, ts, regBody);
    await handleRequest(
      new Request("https://worker.example/internal/agent/register-run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: regBody,
      }),
      env,
      fetcher
    );

    await handleRequest(makeTelegramRequest(5002, 777000111, "/cancel"), env, fetcher);
    const updated = await getTaskById(db, active!.task_id);
    expect(updated?.status).toBe("CANCELLED");
    expect(calls.some((c) => c.url.includes("/runs/987654321/cancel"))).toBe(true);
  });

  it("supports /retry on FAILED tasks and /logs + /usage + /repo + /status + /help", async () => {
    const { fetcher, calls } = createMockFetch({ dispatchStatus: 500, dispatchBody: "GHA down" });
    await handleRequest(makeTelegramRequest(6001, 777000111, "Задача с временной ошибкой"), env, fetcher);
    const failed = (await getRecentTasks(db, 1))[0]!;
    expect(failed.status).toBe("FAILED");

    const okMock = createMockFetch({ dispatchStatus: 204 });
    await handleRequest(makeTelegramRequest(6002, 777000111, "/retry"), env, okMock.fetcher);
    const retried = await getTaskById(db, failed.task_id);
    expect(retried?.status).toBe("ANALYZING");
    expect(retried?.retry_count).toBe(1);

    for (const [idx, cmd] of ["/start", "/help", "/status", "/logs", "/usage", "/repo"].entries()) {
      const res = await handleRequest(
        makeTelegramRequest(6100 + idx, 777000111, cmd),
        env,
        okMock.fetcher
      );
      expect(res.status).toBe(200);
    }

    const events = await getTaskEvents(db, failed.task_id, 20);
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("rejects invalid HMAC signature on internal agent callbacks", async () => {
    const { fetcher } = createMockFetch();
    const res = await handleRequest(
      new Request("https://worker.example/internal/agent/progress", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": String(Math.floor(Date.now() / 1000)),
          "X-Agent-Signature": "0".repeat(64),
        },
        body: JSON.stringify({ task_id: "tsk-1", state: "PLANNING", message: "test" }),
      }),
      env,
      fetcher
    );
    expect(res.status).toBe(401);
  });

  it("splits long Telegram messages into <= 3900 char chunks and masks secrets", () => {
    const longLines = Array.from({ length: 200 }, (_, i) => `Строка лога #${i}: ${"x".repeat(40)}`).join("\n");
    const chunks = splitTelegramMessage(longLines, 3900);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(3900);
    }

    const raw = `token=${env.TELEGRAM_BOT_TOKEN} pat=github_pat_1234567890abcdef123456 or=sk-or-v1-abcdef1234567890123456`;
    const masked = maskSecrets(raw, env);
    expect(masked).not.toContain(env.TELEGRAM_BOT_TOKEN);
    expect(masked).not.toContain("github_pat_");
    expect(masked).not.toContain("sk-or-v1-");
    expect(masked).toContain("[REDACTED]");
  });

  it("auto-dispatches next queued task upon completion and chunks long /logs", async () => {
    const { fetcher, calls } = createMockFetch();
    await handleRequest(makeTelegramRequest(7001, 777000111, "Первая задача"), env, fetcher);
    await handleRequest(makeTelegramRequest(7002, 777000111, "Вторая задача"), env, fetcher);

    const tasksBefore = await getRecentTasks(db, 10);
    const first = tasksBefore.find((t) => t.status === "ANALYZING")!;
    const second = tasksBefore.find((t) => t.status === "QUEUED")!;

    // Emit many progress events to test long /logs chunking
    for (let i = 0; i < 20; i += 1) {
      const pBody = JSON.stringify({
        task_id: first.task_id,
        state: "IMPLEMENTING",
        message: `Длинное событие #${i}: ${"a".repeat(250)}`,
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await signAgentPayload(env.AGENT_CALLBACK_SECRET, ts, pBody);
      await handleRequest(
        new Request("https://worker.example/internal/agent/progress", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Agent-Timestamp": ts,
            "X-Agent-Signature": sig,
          },
          body: pBody,
        }),
        env,
        fetcher
      );
    }

    const callsBeforeLogs = calls.length;
    await handleRequest(makeTelegramRequest(7003, 777000111, `/logs ${first.task_id}`), env, fetcher);
    const logTelegramCalls = calls.slice(callsBeforeLogs).filter((c) => c.url.includes("api.telegram.org"));
    expect(logTelegramCalls.length).toBeGreaterThan(1);

    // Complete first -> second should auto-dispatch from QUEUED to ANALYZING
    const cBody = JSON.stringify({
      task_id: first.task_id,
      status: "PR_CREATED",
      pr_url: "https://github.com/my-org/my-app/pull/99",
      summary: "Выполнено",
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signAgentPayload(env.AGENT_CALLBACK_SECRET, ts, cBody);
    await handleRequest(
      new Request("https://worker.example/internal/agent/complete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: cBody,
      }),
      env,
      fetcher
    );

    const updatedSecond = await getTaskById(db, second.task_id);
    expect(updatedSecond?.status).toBe("ANALYZING");
  });

  it("supports /model, /models, /chat, /mode and encrypted /setkey with runtime-config delivery", async () => {
    const { fetcher, calls } = createMockFetch({ openrouterReply: "Ответ модели общения" });

    // 1. Set separate coding and chat models
    await handleRequest(makeTelegramRequest(8001, 777000111, "/model coding qwen/qwen3-coder:free"), env, fetcher);
    await handleRequest(makeTelegramRequest(8002, 777000111, "/model chat meta-llama/llama-3.3-70b-instruct:free"), env, fetcher);

    // 2. List free models via /models
    const beforeModels = calls.length;
    await handleRequest(makeTelegramRequest(8003, 777000111, "/models"), env, fetcher);
    const modelsText = JSON.parse(calls.slice(beforeModels).find((c) => c.url.includes("sendMessage"))!.body!).text as string;
    expect(modelsText).toContain("qwen/qwen3-coder:free");
    expect(modelsText).not.toContain("openai/gpt-4o");

    // 3. Set OpenRouter API key via /setkey: deletes chat message, encrypts in D1, never echoes plaintext
    const customKey = "sk-or-v1-customuserkey9876543210abcdef";
    const beforeSetKey = calls.length;
    await handleRequest(makeTelegramRequest(8004, 777000111, `/setkey ${customKey}`), env, fetcher);
    const setKeyCalls = calls.slice(beforeSetKey);
    expect(setKeyCalls.some((c) => c.url.includes("deleteMessage"))).toBe(true);
    const setKeyReply = JSON.parse(setKeyCalls.find((c) => c.url.includes("sendMessage"))!.body!).text as string;
    expect(setKeyReply).not.toContain(customKey);
    expect(setKeyReply).toContain("AES-256-GCM");

    // Verify D1 does not store plaintext key
    const rawRow = await db
      .prepare("SELECT setting_value FROM bot_settings WHERE setting_key = 'openrouter_api_key_enc'")
      .first<{ setting_value: string }>();
    expect(rawRow?.setting_value).toBeTruthy();
    expect(rawRow?.setting_value).not.toContain(customKey);

    // 4. Use /chat and /mode chat
    const beforeChat = calls.length;
    await handleRequest(makeTelegramRequest(8005, 777000111, "/chat Что такое D1?"), env, fetcher);
    const chatReq = calls.slice(beforeChat).find((c) => c.url.includes("openrouter.ai/api/v1/chat/completions"));
    expect(chatReq).toBeTruthy();
    expect(JSON.parse(chatReq!.body!).model).toBe("meta-llama/llama-3.3-70b-instruct:free");

    await handleRequest(makeTelegramRequest(8006, 777000111, "/mode chat"), env, fetcher);
    const beforePlainChat = calls.length;
    await handleRequest(makeTelegramRequest(8007, 777000111, "Обычное сообщение в режиме общения"), env, fetcher);
    expect(calls.slice(beforePlainChat).some((c) => c.url.includes("openrouter.ai/api/v1/chat/completions"))).toBe(true);
    expect(calls.slice(beforePlainChat).some((c) => c.url.includes("/dispatches"))).toBe(false);

    // 5. Switch back to code mode and dispatch a coding task; verify workflow gets coding_model_id and /internal/agent/runtime-config decrypts key
    await handleRequest(makeTelegramRequest(8008, 777000111, "/mode code"), env, fetcher);
    await handleRequest(makeTelegramRequest(8009, 777000111, "Добавь тест"), env, fetcher);
    const task = (await getRecentTasks(db, 1))[0]!;
    const dispatchCall = calls.find((c) => c.url.includes("/dispatches"));
    expect(JSON.parse(dispatchCall!.body!).inputs.model_id).toBe("qwen/qwen3-coder:free");

    const rcBody = JSON.stringify({ task_id: task.task_id });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signAgentPayload(env.AGENT_CALLBACK_SECRET, ts, rcBody);
    const rcResp = await handleRequest(
      new Request("https://worker.example/internal/agent/runtime-config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: rcBody,
      }),
      env,
      fetcher
    );
    expect(rcResp.status).toBe(200);
    const rcJson = (await rcResp.json()) as { coding_model_id: string; openrouter_api_key: string };
    expect(rcJson.coding_model_id).toBe("qwen/qwen3-coder:free");
    expect(rcJson.openrouter_api_key).toBe(customKey);

    // 6. /setkey reset clears stored key
    await handleRequest(makeTelegramRequest(8010, 777000111, "/setkey reset"), env, fetcher);
    const cleared = await db
      .prepare("SELECT setting_value FROM bot_settings WHERE setting_key = 'openrouter_api_key_enc'")
      .first();
    expect(cleared).toBeNull();
  });

  it("supports switching between configured repositories (Romance Club bot & Airdrop bot) and blocks unapproved repos", async () => {
    const multiEnv = createTestEnv(db, {
      ALLOWED_REPOS: JSON.stringify([
        {
          alias: "rc",
          name: "Бот по Клубу Романтики",
          owner: "my-org",
          repo: "romance-club-bot",
          base_branch: "main",
          keywords: ["кр", "клуб", "романтики"],
        },
        {
          alias: "airdrop",
          name: "Бот по эирдропу",
          owner: "my-org",
          repo: "airdrop-bot",
          base_branch: "develop",
          keywords: ["эирдроп", "дроп"],
        },
      ]),
    });
    const { fetcher, calls } = createMockFetch();

    // 1. /repo lists both repositories
    await handleRequest(makeTelegramRequest(9001, 777000111, "/repo"), multiEnv, fetcher);
    const listText = JSON.parse(calls[0]!.body!).text as string;
    expect(listText).toContain("Бот по Клубу Романтики");
    expect(listText).toContain("Бот по эирдропу");

    // 2. Reject switching to unapproved external repo
    const beforeBad = calls.length;
    await handleRequest(makeTelegramRequest(9002, 777000111, "/repo evil/hacked-repo"), multiEnv, fetcher);
    const badText = JSON.parse(calls.slice(beforeBad).find((c) => c.url.includes("sendMessage"))!.body!).text as string;
    expect(badText).toContain("не найден в разрешённом списке");

    // 3. Switch to Airdrop bot using Russian keyword
    await handleRequest(makeTelegramRequest(9003, 777000111, "/repo эирдроп"), multiEnv, fetcher);
    await handleRequest(makeTelegramRequest(9004, 777000111, "Исправь таймер клейма"), multiEnv, fetcher);

    const airdropTask = (await getRecentTasks(db, 1))[0]!;
    expect(airdropTask.repo_owner).toBe("my-org");
    expect(airdropTask.repo_name).toBe("airdrop-bot");
    expect(airdropTask.base_branch).toBe("develop");

    const dispatchCall = calls.find((c) => c.url.includes("/dispatches"));
    const dispatchInputs = JSON.parse(dispatchCall!.body!).inputs;
    expect(dispatchInputs.target_owner).toBe("my-org");
    expect(dispatchInputs.target_repo).toBe("airdrop-bot");
    expect(dispatchInputs.base_branch).toBe("develop");

    // 4. Verify runtime-config returns the task's bound repo
    const rcBody = JSON.stringify({ task_id: airdropTask.task_id });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signAgentPayload(multiEnv.AGENT_CALLBACK_SECRET, ts, rcBody);
    const rcResp = await handleRequest(
      new Request("https://worker.example/internal/agent/runtime-config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: rcBody,
      }),
      multiEnv,
      fetcher
    );
    const rcJson = (await rcResp.json()) as { repo_owner: string; repo_name: string; base_branch: string };
    expect(rcJson.repo_owner).toBe("my-org");
    expect(rcJson.repo_name).toBe("airdrop-bot");
    expect(rcJson.base_branch).toBe("develop");

    // 5. Switch back to Romance Club bot by alias
    const beforeRc = calls.length;
    await handleRequest(makeTelegramRequest(9005, 777000111, "/repo rc"), multiEnv, fetcher);
    const rcSwitchMsg = JSON.parse(calls.slice(beforeRc).find((c) => c.url.includes("sendMessage"))!.body!).text as string;
    expect(rcSwitchMsg).toContain("Бот по Клубу Романтики");
  });

  it("registers Telegram webhook via Worker /internal/setup-webhook only with valid webhook secret", async () => {
    const { fetcher, calls } = createMockFetch();
    const badResp = await handleRequest(
      new Request("https://worker.example/internal/setup-webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
      }),
      env,
      fetcher
    );
    expect(badResp.status).toBe(401);

    const okResp = await handleRequest(
      new Request("https://worker.example/internal/setup-webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET },
      }),
      env,
      fetcher
    );
    expect(okResp.status).toBe(200);
    const data = (await okResp.json()) as { ok: boolean; webhook_url: string };
    expect(data.ok).toBe(true);
    expect(data.webhook_url).toBe("https://worker.example/webhook/telegram");
    expect(calls.some((c) => c.url.includes("/setWebhook"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/getWebhookInfo"))).toBe(true);
  });

  it("supports switching AI providers (OpenRouter <-> AnyModel) with isolated keys and SSRF guard", async () => {
    const { fetcher, calls } = createMockFetch({ openrouterReply: "Ответ AnyModel" });
    const orKey = "sk-or-v1-openrouterkey1234567890abcd";
    const amKey = "am_anymodelkey1234567890abcdef";

    // Store separate keys for OpenRouter and AnyModel
    await handleRequest(makeTelegramRequest(9101, 777000111, `/setkey openrouter ${orKey}`), env, fetcher);
    await handleRequest(makeTelegramRequest(9102, 777000111, `/setkey anymodel ${amKey}`), env, fetcher);

    // Reject insecure / private custom URL (SSRF protection)
    const beforeSsrf = calls.length;
    await handleRequest(makeTelegramRequest(9103, 777000111, "/provider custom http://127.0.0.1:8080/v1"), env, fetcher);
    const ssrfMsg = JSON.parse(calls.slice(beforeSsrf).find((c) => c.url.includes("sendMessage"))!.body!).text as string;
    expect(ssrfMsg).toContain("https://");

    // Switch to AnyModel, list models, select Claude, and chat
    await handleRequest(makeTelegramRequest(9104, 777000111, "/provider anymodel"), env, fetcher);
    const beforeModels = calls.length;
    await handleRequest(makeTelegramRequest(9105, 777000111, "/models"), env, fetcher);
    const modelsText = JSON.parse(calls.slice(beforeModels).find((c) => c.url.includes("sendMessage"))!.body!).text as string;
    expect(modelsText).toContain("anthropic/claude-sonnet-4");

    await handleRequest(makeTelegramRequest(9106, 777000111, "/model anthropic/claude-sonnet-4"), env, fetcher);
    const beforeChat = calls.length;
    await handleRequest(makeTelegramRequest(9107, 777000111, "/chat Привет"), env, fetcher);
    expect(calls.slice(beforeChat).some((c) => c.url === "https://anymodel.org/v1/chat/completions")).toBe(true);

    // Dispatch coding task and check runtime-config delivers AnyModel base_url + key
    await handleRequest(makeTelegramRequest(9108, 777000111, "Добавь логгер"), env, fetcher);
    const task = (await getRecentTasks(db, 1))[0]!;
    const rcBody = JSON.stringify({ task_id: task.task_id });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signAgentPayload(env.AGENT_CALLBACK_SECRET, ts, rcBody);
    const rcResp = await handleRequest(
      new Request("https://worker.example/internal/agent/runtime-config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: rcBody,
      }),
      env,
      fetcher
    );
    const rcJson = (await rcResp.json()) as {
      coding_provider: string;
      coding_base_url: string;
      coding_model_id: string;
      api_key: string;
    };
    expect(rcJson.coding_provider).toBe("anymodel");
    expect(rcJson.coding_base_url).toBe("https://anymodel.org/v1");
    expect(rcJson.coding_model_id).toBe("anthropic/claude-sonnet-4");
    expect(rcJson.api_key).toBe(amKey);

    // Switch back to OpenRouter and verify OpenRouter key is preserved
    await handleRequest(makeTelegramRequest(9109, 777000111, "/provider openrouter"), env, fetcher);
    const rcResp2 = await handleRequest(
      new Request("https://worker.example/internal/agent/runtime-config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: rcBody,
      }),
      env,
      fetcher
    );
    const rcJson2 = (await rcResp2.json()) as { coding_provider: string; api_key: string };
    expect(rcJson2.coding_provider).toBe("openrouter");
    expect(rcJson2.api_key).toBe(orKey);
  });

  it("supports free coding model presets, aliases, inline keyboard buttons, and authorized callback_query", async () => {
    const { fetcher, calls } = createMockFetch();

    // 1. /model without args shows presets and inline keyboard
    await handleRequest(makeTelegramRequest(9201, 777000111, "/model"), env, fetcher);
    const modelMsgBody = JSON.parse(calls.find((c) => c.url.includes("sendMessage"))!.body!) as {
      text: string;
      reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    };
    expect(modelMsgBody.text).toContain("qwen/qwen3-coder:free");
    expect(modelMsgBody.text).toContain("deepseek/deepseek-r1:free");
    expect(modelMsgBody.text).toContain("z-ai/glm-4.5-air:free");
    expect(modelMsgBody.text).toContain("openai/gpt-oss-120b:free");
    expect(modelMsgBody.text).toContain("mistralai/mistral-small-3.1-24b-instruct:free");
    expect(modelMsgBody.reply_markup?.inline_keyboard.length).toBeGreaterThanOrEqual(5);

    // 2. Select via short aliases and numeric index
    await handleRequest(makeTelegramRequest(9202, 777000111, "/model coding glm45"), env, fetcher);
    await handleRequest(makeTelegramRequest(9203, 777000111, "/model chat 9"), env, fetcher);
    const codingRow = await db
      .prepare("SELECT setting_value FROM bot_settings WHERE setting_key = 'coding_model_id'")
      .first<{ setting_value: string }>();
    const chatRow = await db
      .prepare("SELECT setting_value FROM bot_settings WHERE setting_key = 'chat_model_id'")
      .first<{ setting_value: string }>();
    expect(codingRow?.setting_value).toBe("z-ai/glm-4.5-air:free");
    expect(chatRow?.setting_value).toBe("mistralai/mistral-small-3.1-24b-instruct:free");

    // 3. Reject unauthorized callback_query
    const badCb = await handleRequest(
      new Request("https://worker.example/webhook/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 9204,
          callback_query: {
            id: "cb-bad",
            from: { id: 999999999 },
            data: "mdl:set:code:qwen3",
          },
        }),
      }),
      env,
      fetcher
    );
    expect(badCb.status).toBe(403);

    // 4. Authorized callback_query updates model and answers callback
    const beforeCb = calls.length;
    const okCb = await handleRequest(
      new Request("https://worker.example/webhook/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 9205,
          callback_query: {
            id: "cb-ok-1",
            from: { id: 777000111 },
            message: { message_id: 10, chat: { id: 777000111, type: "private" }, date: 1700000000 },
            data: "mdl:set:code:qwen3",
          },
        }),
      }),
      env,
      fetcher
    );
    expect(okCb.status).toBe(200);
    expect(calls.slice(beforeCb).some((c) => c.url.includes("answerCallbackQuery"))).toBe(true);
    const updatedCoding = await db
      .prepare("SELECT setting_value FROM bot_settings WHERE setting_key = 'coding_model_id'")
      .first<{ setting_value: string }>();
    expect(updatedCoding?.setting_value).toBe("qwen/qwen3-coder:free");
  });

  it("preserves task_id (tsk-...) in maskSecrets while redacting real sk- keys, and keeps chat memory until /clear", async () => {
    const taskId = "tsk-20261210150311-a1b2c3";
    const realSk = "sk-proj-abcdef123456789012345678";
    const masked = maskSecrets(`Задача ${taskId} и ключ=${realSk}`, env);
    expect(masked).toContain(taskId);
    expect(masked).not.toContain(realSk);

    const { fetcher, calls } = createMockFetch({ openrouterReply: "Помню про Клуб Романтики!" });
    await handleRequest(makeTelegramRequest(9301, 777000111, "/setkey openrouter sk-or-v1-testkey1234567890abcd"), env, fetcher);

    // First chat turn
    await handleRequest(makeTelegramRequest(9302, 777000111, "/chat Обсуждаем бота по Клубу Романтики"), env, fetcher);
    // Second chat turn should receive prior user+assistant turns in messages
    const beforeSecond = calls.length;
    await handleRequest(makeTelegramRequest(9303, 777000111, "/chat Что мы только что обсуждали?"), env, fetcher);
    const secondReq = calls.slice(beforeSecond).find((c) => c.url.includes("/chat/completions"));
    const secondMessages = JSON.parse(secondReq!.body!).messages as Array<{ role: string; content: string }>;
    expect(secondMessages.some((m) => m.role === "user" && m.content.includes("Клубу Романтики"))).toBe(true);
    expect(secondMessages.some((m) => m.role === "assistant" && m.content.includes("Помню про Клуб Романтики!"))).toBe(true);

    // /clear wipes chat history
    await handleRequest(makeTelegramRequest(9304, 777000111, "/clear"), env, fetcher);
    const beforeThird = calls.length;
    await handleRequest(makeTelegramRequest(9305, 777000111, "/chat Новый вопрос"), env, fetcher);
    const thirdReq = calls.slice(beforeThird).find((c) => c.url.includes("/chat/completions"));
    const thirdMessages = JSON.parse(thirdReq!.body!).messages as Array<{ role: string; content: string }>;
    expect(thirdMessages.some((m) => m.content.includes("Помню про Клубу Романтики!"))).toBe(false);
  });

  it("delivers recent chat messages, repo alias, and recent repo tasks to coding agent runtime-config", async () => {
    const multiEnv = createTestEnv(db, {
      ALLOWED_REPOS: JSON.stringify([
        { alias: "rc", name: "Бот по Клубу Романтики", owner: "VuirusTG", repo: "club_romance_bot", base_branch: "main" },
        { alias: "airdrop", name: "Бот по эирдропу", owner: "VuirusTG", repo: "airdrop-bot", base_branch: "main" },
      ]),
    });
    const { fetcher } = createMockFetch({ openrouterReply: "Нужно обновить handler updates.py" });
    await handleRequest(makeTelegramRequest(9401, 777000111, "/setkey openrouter sk-or-v1-testkey1234567890abcd"), multiEnv, fetcher);

    // 1. Create and finish an earlier task for rc
    await handleRequest(makeTelegramRequest(9402, 777000111, "Первая задача по гайдам КР"), multiEnv, fetcher);
    const first = (await getRecentTasks(db, 1))[0]!;
    const cBody = JSON.stringify({
      task_id: first.task_id,
      status: "PR_CREATED",
      pr_url: "https://github.com/VuirusTG/club_romance_bot/pull/10",
      summary: "Добавлен импорт гайдов",
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signAgentPayload(multiEnv.AGENT_CALLBACK_SECRET, ts, cBody);
    await handleRequest(
      new Request("https://worker.example/internal/agent/complete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig,
        },
        body: cBody,
      }),
      multiEnv,
      fetcher
    );

    // 2. Chat with bot about the next step
    await handleRequest(makeTelegramRequest(9403, 777000111, "/chat Обсуждаем проверку новостей"), multiEnv, fetcher);

    // 3. Submit second related coding task
    await handleRequest(makeTelegramRequest(9404, 777000111, "Добавь автопроверку новостей к гайдам"), multiEnv, fetcher);
    const second = (await getRecentTasks(db, 1))[0]!;

    const rcBody = JSON.stringify({ task_id: second.task_id });
    const sig2 = await signAgentPayload(multiEnv.AGENT_CALLBACK_SECRET, ts, rcBody);
    const rcResp = await handleRequest(
      new Request("https://worker.example/internal/agent/runtime-config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Timestamp": ts,
          "X-Agent-Signature": sig2,
        },
        body: rcBody,
      }),
      multiEnv,
      fetcher
    );
    const rcJson = (await rcResp.json()) as {
      repo_alias: string;
      recent_chat_messages: Array<{ role: string; content: string }>;
      recent_tasks: Array<{ task_id: string; summary: string }>;
    };
    expect(rcJson.repo_alias).toBe("rc");
    expect(rcJson.recent_chat_messages.some((m) => m.content.includes("Обсуждаем проверку новостей"))).toBe(true);
    expect(rcJson.recent_tasks.length).toBe(1);
    expect(rcJson.recent_tasks[0]?.task_id).toBe(first.task_id);
    expect(rcJson.recent_tasks[0]?.summary).toContain("Добавлен импорт гайдов");
  });
});

import { handleAgentCallback } from "./callbacks";
import { handleCallbackQuery, handleOwnerMessage } from "./commands";
import { claimUpdateId } from "./db";
import { getAllowedRepos } from "./repos";
import { isAuthorizedOwner, maskSecrets, verifyTelegramWebhook } from "./security";
import type { Env, FetchLike, TelegramUpdate } from "./types";

export async function handleRequest(
  request: Request,
  env: Env,
  fetcher: FetchLike = fetch
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    const allowed = getAllowedRepos(env);
    return new Response(
      JSON.stringify({
        ok: true,
        service: "free-telegram-coding-agent",
        repos: allowed.map((r) => ({ alias: r.alias, repo: `${r.owner}/${r.repo}`, baseBranch: r.baseBranch })),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  if (request.method === "POST" && url.pathname.startsWith("/internal/agent/")) {
    return handleAgentCallback(request, env, url.pathname, fetcher);
  }

  if (request.method === "POST" && url.pathname === "/internal/setup-webhook") {
    if (!verifyTelegramWebhook(request, env)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const token = env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      return new Response(JSON.stringify({ ok: false, error: "TELEGRAM_BOT_TOKEN не задан" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    const webhookUrl = `${url.origin}/webhook/telegram`;
    try {
      const setResp = await fetcher(`https://api.telegram.org/bot${token}/setWebhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: env.TELEGRAM_WEBHOOK_SECRET.trim(),
          allowed_updates: ["message", "callback_query"],
        }),
      });
      const setData = await setResp.json();
      const infoResp = await fetcher(`https://api.telegram.org/bot${token}/getWebhookInfo`);
      const infoData = await infoResp.json();
      return new Response(
        maskSecrets(
          JSON.stringify({ ok: true, webhook_url: webhookUrl, set_webhook: setData, webhook_info: infoData }),
          env
        ),
        { status: setResp.ok ? 200 : 502, headers: { "Content-Type": "application/json" } }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return new Response(
        JSON.stringify({ ok: false, error: maskSecrets(msg, env) }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  if (request.method === "POST" && url.pathname === "/webhook/telegram") {
    if (!verifyTelegramWebhook(request, env)) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update: TelegramUpdate;
    try {
      update = (await request.json()) as TelegramUpdate;
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (typeof update.update_id !== "number") {
      return new Response("Bad Request", { status: 400 });
    }

    const callbackQuery = update.callback_query;
    if (callbackQuery) {
      if (!isAuthorizedOwner(callbackQuery.from?.id, env)) {
        return new Response("Forbidden", { status: 403 });
      }
      const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);
      const isFresh = await claimUpdateId(env.DB, update.update_id, chatId);
      if (!isFresh) {
        return new Response("OK", { status: 200 });
      }
      await handleCallbackQuery(env, callbackQuery, fetcher);
      return new Response("OK", { status: 200 });
    }

    const message = update.message;
    if (!message) {
      return new Response("OK", { status: 200 });
    }

    if (!isAuthorizedOwner(message.from?.id, env)) {
      // Do not record unauthorized updates or leak internals; return 403.
      return new Response("Forbidden", { status: 403 });
    }

    const isFresh = await claimUpdateId(env.DB, update.update_id, String(message.chat.id));
    if (!isFresh) {
      // Idempotent duplicate delivery from Telegram: acknowledge cleanly.
      return new Response("OK", { status: 200 });
    }

    await handleOwnerMessage(env, message, fetcher);
    return new Response("OK", { status: 200 });
  }

  return new Response("Not Found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};

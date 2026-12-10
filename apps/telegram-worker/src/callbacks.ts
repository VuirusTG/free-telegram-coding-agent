import {
  completeTask,
  getBotSettings,
  getRecentChatMessages,
  getRecentTasksForRepo,
  getTaskById,
  registerWorkflowRun,
  updateTaskProgress,
} from "./db";
import { dispatchNextQueuedIfIdle } from "./github";
import { resolveProviderApiKey, resolveProviderConfig } from "./providers";
import { getAllowedRepos } from "./repos";
import { maskSecrets, verifyAgentCallbackSignature } from "./security";
import { escapeHtml, sendTelegramMessage, translateState } from "./telegram";
import {
  TASK_STATES,
  type CompletePayload,
  type Env,
  type FetchLike,
  type ProgressPayload,
  type RegisterRunPayload,
  type TaskState,
} from "./types";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function isValidTaskState(value: string): value is TaskState {
  return (TASK_STATES as readonly string[]).includes(value);
}

export async function handleAgentCallback(
  request: Request,
  env: Env,
  pathname: string,
  fetcher: FetchLike = fetch
): Promise<Response> {
  const rawBody = await request.text();
  const validSig = await verifyAgentCallbackSignature(request, rawBody, env);
  if (!validSig) {
    return jsonResponse({ ok: false, error: "Invalid callback signature" }, 401);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
  }

  const ownerChatId = env.TELEGRAM_OWNER_ID.trim();

  if (pathname === "/internal/agent/register-run") {
    const payload = parsed as unknown as RegisterRunPayload;
    if (!payload.task_id || !payload.github_run_id) {
      return jsonResponse({ ok: false, error: "task_id and github_run_id required" }, 400);
    }
    const task = await getTaskById(env.DB, payload.task_id);
    if (!task) {
      return jsonResponse({ ok: false, error: "Task not found" }, 404);
    }
    await registerWorkflowRun(
      env.DB,
      payload.task_id,
      String(payload.github_run_id),
      payload.github_run_url
    );
    return jsonResponse({ ok: true, status: task.status });
  }

  if (pathname === "/internal/agent/task-status") {
    const taskId = typeof parsed.task_id === "string" ? parsed.task_id : "";
    if (!taskId) {
      return jsonResponse({ ok: false, error: "task_id required" }, 400);
    }
    const task = await getTaskById(env.DB, taskId);
    if (!task) {
      return jsonResponse({ ok: false, error: "Task not found" }, 404);
    }
    return jsonResponse({ ok: true, task_id: task.task_id, status: task.status });
  }

  if (pathname === "/internal/agent/runtime-config") {
    const taskId = typeof parsed.task_id === "string" ? parsed.task_id : "";
    if (!taskId) {
      return jsonResponse({ ok: false, error: "task_id required" }, 400);
    }
    const task = await getTaskById(env.DB, taskId);
    if (!task) {
      return jsonResponse({ ok: false, error: "Task not found" }, 404);
    }
    const settings = await getBotSettings(env.DB, env);
    const codingProvCfg = resolveProviderConfig(settings.codingProvider, settings.customBaseUrl, env);
    const keyInfo = await resolveProviderApiKey(env.DB, env, settings.codingProvider);
    const exposedKey =
      keyInfo.source === "telegram" || (settings.codingProvider !== "openrouter" && keyInfo.apiKey)
        ? keyInfo.apiKey
        : null;

    const allowedRepos = getAllowedRepos(env);
    const matchedRepo = allowedRepos.find(
      (r) =>
        r.owner.toLowerCase() === task.repo_owner.toLowerCase() &&
        r.repo.toLowerCase() === task.repo_name.toLowerCase()
    );

    const [recentChatRaw, recentTasksRaw] = await Promise.all([
      getRecentChatMessages(env.DB, ownerChatId, 8),
      getRecentTasksForRepo(env.DB, task.repo_owner, task.repo_name, task.task_id, 5),
    ]);

    const extraSecrets = exposedKey ? [exposedKey] : [];
    const recentChat = recentChatRaw.map((m) => ({
      role: m.role,
      content: maskSecrets(m.content, env, extraSecrets).slice(0, 800),
    }));
    const recentTasks = recentTasksRaw.map((t) => ({
      task_id: t.task_id,
      status: t.status,
      prompt: maskSecrets(t.prompt, env, extraSecrets).slice(0, 300),
      branch_name: t.branch_name,
      pr_url: t.pr_url,
      summary: t.summary ? maskSecrets(t.summary, env, extraSecrets).slice(0, 400) : null,
      error_message: t.error_message ? maskSecrets(t.error_message, env, extraSecrets).slice(0, 250) : null,
    }));

    return jsonResponse({
      ok: true,
      repo_owner: task.repo_owner,
      repo_name: task.repo_name,
      base_branch: task.base_branch,
      repo_alias: matchedRepo?.alias ?? null,
      coding_provider: codingProvCfg.id,
      coding_base_url: codingProvCfg.baseUrl,
      coding_model_id: settings.codingModelId,
      chat_model_id: settings.chatModelId,
      api_key: exposedKey,
      openrouter_api_key: exposedKey,
      recent_chat_messages: recentChat,
      recent_tasks: recentTasks,
    });
  }

  if (pathname === "/internal/agent/progress") {
    const payload = parsed as unknown as ProgressPayload;
    if (!payload.task_id || !payload.state || !isValidTaskState(payload.state)) {
      return jsonResponse({ ok: false, error: "Valid task_id and state required" }, 400);
    }
    const updated = await updateTaskProgress(
      env.DB,
      {
        taskId: payload.task_id,
        state: payload.state,
        message: payload.message || payload.state,
        eventType: payload.event_type || "STATE_CHANGE",
        branchName: payload.branch_name,
        fixIterations: payload.fix_iterations,
        llmRequestsDelta: payload.llm_requests_delta,
      },
      env
    );

    if (!updated) {
      return jsonResponse({ ok: false, error: "Task not found" }, 404);
    }

    if (payload.notify_user && updated.status !== "CANCELLED") {
      const safeMsg = maskSecrets(payload.message || "", env);
      await sendTelegramMessage(
        env,
        ownerChatId,
        `${translateState(updated.status)} (<code>${escapeHtml(updated.task_id)}</code>)\n${escapeHtml(safeMsg)}`,
        { fetcher }
      );
    }

    return jsonResponse({ ok: true, status: updated.status });
  }

  if (pathname === "/internal/agent/complete") {
    const payload = parsed as unknown as CompletePayload;
    if (!payload.task_id || !payload.status) {
      return jsonResponse({ ok: false, error: "task_id and status required" }, 400);
    }
    if (!["PR_CREATED", "FAILED", "CANCELLED", "WAITING_FOR_QUOTA"].includes(payload.status)) {
      return jsonResponse({ ok: false, error: "Invalid completion status" }, 400);
    }

    const updated = await completeTask(
      env.DB,
      {
        taskId: payload.task_id,
        status: payload.status,
        summary: payload.summary,
        errorMessage: payload.error_message,
        branchName: payload.branch_name,
        prUrl: payload.pr_url,
        prNumber: payload.pr_number,
        fixIterations: payload.fix_iterations,
        llmRequestsDelta: payload.llm_requests_delta,
        durationSec: payload.duration_sec,
      },
      env
    );

    if (!updated) {
      return jsonResponse({ ok: false, error: "Task not found" }, 404);
    }

    if (updated.status === "PR_CREATED") {
      const report = [
        `✅ <b>Pull Request создан!</b> (<code>${escapeHtml(updated.task_id)}</code>)`,
        `Репозиторий: <code>${escapeHtml(updated.repo_owner)}/${escapeHtml(updated.repo_name)}</code>`,
        updated.branch_name ? `Ветка: <code>${escapeHtml(updated.branch_name)}</code>` : null,
        updated.pr_url ? `Ссылка на PR: ${escapeHtml(updated.pr_url)}` : null,
        `Итераций исправления: ${updated.fix_iterations} | Запросов LLM: ${updated.llm_requests}`,
        updated.summary ? `\n<b>Итог:</b>\n${escapeHtml(maskSecrets(updated.summary, env))}` : null,
      ]
        .filter((v): v is string => v !== null)
        .join("\n");
      await sendTelegramMessage(env, ownerChatId, report, { fetcher });
    } else if (updated.status === "WAITING_FOR_QUOTA") {
      const msg = [
        `⏳ <b>Работа остановлена из-за исчерпания квоты</b> (<code>${escapeHtml(updated.task_id)}</code>)`,
        updated.error_message ? escapeHtml(maskSecrets(updated.error_message, env)) : "",
        "После обновления суточного лимита (00:00 UTC) используйте <code>/retry</code>.",
      ]
        .filter(Boolean)
        .join("\n");
      await sendTelegramMessage(env, ownerChatId, msg, { fetcher });
    } else if (updated.status === "FAILED") {
      const msg = [
        `❌ <b>Задача завершилась с ошибкой</b> (<code>${escapeHtml(updated.task_id)}</code>)`,
        updated.error_message ? `Причина: <code>${escapeHtml(maskSecrets(updated.error_message, env))}</code>` : "",
        `Используйте <code>/logs ${escapeHtml(updated.task_id)}</code> для диагностики или <code>/retry ${escapeHtml(updated.task_id)}</code> для повтора.`,
      ]
        .filter(Boolean)
        .join("\n");
      await sendTelegramMessage(env, ownerChatId, msg, { fetcher });
    }

    // Trigger next queued task automatically if available
    const next = await dispatchNextQueuedIfIdle(env, fetcher);
    if (next) {
      const nextMsg = next.outcome.ok
        ? `🚀 Из очереди запущена следующая задача: <code>${escapeHtml(next.task.task_id)}</code>.`
        : `⚠️ Следующая задача в очереди <code>${escapeHtml(next.task.task_id)}</code> не запущена: ${escapeHtml(next.outcome.message)}`;
      await sendTelegramMessage(env, ownerChatId, nextMsg, { fetcher });
    }

    return jsonResponse({ ok: true, status: updated.status });
  }

  return jsonResponse({ ok: false, error: "Not found" }, 404);
}

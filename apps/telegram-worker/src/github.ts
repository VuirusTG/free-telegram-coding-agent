import {
  addTaskEvent,
  getBotSettings,
  getDailyUsage,
  getNextQueuedTask,
  incrementDailyWorkflowRuns,
  markDispatchFailed,
  tryClaimTaskForDispatch,
  utcToday,
} from "./db";
import { getIntLimit, maskSecrets } from "./security";
import { getProviderDailyLimit } from "./openrouter";
import type { Env, FetchLike, TaskRecord } from "./types";

export interface DispatchOutcome {
  ok: boolean;
  status: "DISPATCHED" | "QUEUED_BUSY" | "QUOTA_EXCEEDED" | "ERROR";
  message: string;
}

export async function dispatchGitHubWorkflow(
  env: Env,
  task: TaskRecord,
  fetcher: FetchLike = fetch
): Promise<{ ok: true } | { ok: false; quotaExceeded: boolean; error: string }> {
  const token = env.GITHUB_ACTIONS_DISPATCH_TOKEN?.trim();
  if (!token) {
    return { ok: false, quotaExceeded: false, error: "Не настроен GITHUB_ACTIONS_DISPATCH_TOKEN" };
  }

  const wfOwner = env.WORKFLOW_REPO_OWNER || env.GITHUB_OWNER;
  const wfRepo = env.WORKFLOW_REPO_NAME || env.GITHUB_REPO;
  const wfFile = env.WORKFLOW_FILE_NAME || "coding-agent.yml";
  const wfRef = env.WORKFLOW_REF || env.GITHUB_BASE_BRANCH || "main";

  const url = `https://api.github.com/repos/${encodeURIComponent(wfOwner)}/${encodeURIComponent(wfRepo)}/actions/workflows/${encodeURIComponent(wfFile)}/dispatches`;

  const settings = await getBotSettings(env.DB, env);

  const payload = {
    ref: wfRef,
    inputs: {
      task_id: task.task_id,
      prompt: task.prompt.slice(0, 4000),
      model_id: settings.codingModelId,
      target_owner: task.repo_owner,
      target_repo: task.repo_name,
      base_branch: task.base_branch,
    },
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetcher(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "free-telegram-coding-agent-worker",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (response.status === 204 || response.ok) {
        return { ok: true };
      }

      const bodyText = maskSecrets(await response.text(), env).slice(0, 400);
      const lower = bodyText.toLowerCase();
      const isQuota =
        response.status === 429 ||
        (response.status === 403 &&
          (lower.includes("rate limit") ||
            lower.includes("quota") ||
            lower.includes("spending limit") ||
            lower.includes("billing")));

      if (isQuota) {
        return {
          ok: false,
          quotaExceeded: true,
          error: `Лимит GitHub Actions / API исчерпан (HTTP ${response.status}): ${bodyText}`,
        };
      }

      if (response.status >= 500 && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
        continue;
      }

      return {
        ok: false,
        quotaExceeded: false,
        error: `Ошибка запуска workflow (HTTP ${response.status}): ${bodyText}`,
      };
    } catch (err) {
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, quotaExceeded: false, error: maskSecrets(msg, env) };
    }
  }

  return { ok: false, quotaExceeded: false, error: "Не удалось связаться с GitHub Actions API" };
}

export async function cancelGitHubWorkflowRun(
  env: Env,
  runId: string,
  fetcher: FetchLike = fetch
): Promise<boolean> {
  const token = env.GITHUB_ACTIONS_DISPATCH_TOKEN?.trim();
  if (!token || !runId) return false;

  const wfOwner = env.WORKFLOW_REPO_OWNER || env.GITHUB_OWNER;
  const wfRepo = env.WORKFLOW_REPO_NAME || env.GITHUB_REPO;
  const url = `https://api.github.com/repos/${encodeURIComponent(wfOwner)}/${encodeURIComponent(wfRepo)}/actions/runs/${encodeURIComponent(runId)}/cancel`;

  try {
    const resp = await fetcher(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "free-telegram-coding-agent-worker",
      },
    });
    return resp.status === 202 || resp.ok;
  } catch {
    return false;
  }
}

export async function tryDispatchTask(
  env: Env,
  task: TaskRecord,
  fetcher: FetchLike = fetch
): Promise<DispatchOutcome> {
  const today = utcToday();
  const [usage, settings] = await Promise.all([
    getDailyUsage(env.DB, today),
    getBotSettings(env.DB, env),
  ]);
  const maxRuns = getIntLimit(env.MAX_DAILY_WORKFLOW_RUNS, 10);
  const maxLlm = getProviderDailyLimit(env, settings.codingProvider);

  if ((usage?.workflow_runs ?? 0) >= maxRuns) {
    const msg = `Достигнут суточный лимит запусков GitHub Actions (${usage?.workflow_runs ?? 0}/${maxRuns}).`;
    await markDispatchFailed(env.DB, task.task_id, "WAITING_FOR_QUOTA", msg, env);
    return { ok: false, status: "QUOTA_EXCEEDED", message: msg };
  }

  if ((usage?.llm_requests ?? 0) >= maxLlm) {
    const msg = `Достигнут суточный лимит запросов к ИИ (${usage?.llm_requests ?? 0}/${maxLlm}).`;
    await markDispatchFailed(env.DB, task.task_id, "WAITING_FOR_QUOTA", msg, env);
    return { ok: false, status: "QUOTA_EXCEEDED", message: msg };
  }

  const claim = await tryClaimTaskForDispatch(env.DB, task.task_id);
  if (!claim.claimed) {
    return {
      ok: false,
      status: "QUEUED_BUSY",
      message: "Другая задача уже выполняется. Новая задача останется в очереди.",
    };
  }

  const dispatched = await dispatchGitHubWorkflow(env, task, fetcher);
  if (!dispatched.ok) {
    await markDispatchFailed(
      env.DB,
      task.task_id,
      dispatched.quotaExceeded ? "WAITING_FOR_QUOTA" : "FAILED",
      dispatched.error,
      env
    );
    return {
      ok: false,
      status: dispatched.quotaExceeded ? "QUOTA_EXCEEDED" : "ERROR",
      message: dispatched.error,
    };
  }

  await incrementDailyWorkflowRuns(env.DB, today);
  await addTaskEvent(
    env.DB,
    task.task_id,
    "WORKFLOW_DISPATCHED",
    "ANALYZING",
    "Задача отправлена в GitHub Actions для выполнения."
  );

  return {
    ok: true,
    status: "DISPATCHED",
    message: `Задача ${task.task_id} запущена в GitHub Actions.`,
  };
}

export async function dispatchNextQueuedIfIdle(
  env: Env,
  fetcher: FetchLike = fetch
): Promise<{ task: TaskRecord; outcome: DispatchOutcome } | null> {
  const nextTask = await getNextQueuedTask(env.DB);
  if (!nextTask) return null;
  const outcome = await tryDispatchTask(env, nextTask, fetcher);
  return { task: nextTask, outcome };
}

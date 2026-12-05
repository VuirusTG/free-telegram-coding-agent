import {
  cancelTaskInDb,
  clearEncryptedApiKey,
  countQueuedTasks,
  createTask,
  deleteBotSetting,
  getActiveTask,
  getBotSettings,
  getDailyUsage,
  getRecentTasks,
  getTaskById,
  getTaskEvents,
  getTotalUsageStats,
  requeueTaskForRetry,
  saveEncryptedApiKey,
  setBotSetting,
  utcToday,
} from "./db";
import { cancelGitHubWorkflowRun, tryDispatchTask } from "./github";
import { fetchOpenRouterFreeModels, sendOpenRouterChat } from "./openrouter";
import { detectDisallowedRepoUrl, findAllowedRepo, getActiveRepo } from "./repos";
import {
  getIntLimit,
  isFreeModelId,
  isValidModelId,
} from "./security";
import {
  deleteTelegramMessage,
  escapeHtml,
  formatHelpMessage,
  formatLogsMessage,
  formatTaskLine,
  formatUsageMessage,
  sendTelegramMessage,
} from "./telegram";
import type { Env, FetchLike, TelegramMessage } from "./types";

function generateTaskId(): string {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomUUID().slice(0, 6);
  return `tsk-${stamp}-${rand}`;
}

function parseCommand(text: string): { cmd: string; args: string } {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return { cmd: "", args: trimmed };
  }
  const spaceIdx = trimmed.search(/\s/);
  const rawCmd = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const args = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const cmd = rawCmd.split("@")[0]?.toLowerCase() ?? "";
  return { cmd, args };
}

async function handleChatTurn(
  env: Env,
  chatId: number,
  prompt: string,
  fetcher: FetchLike
): Promise<void> {
  const res = await sendOpenRouterChat(env, prompt, fetcher);
  if (!res.ok) {
    await sendTelegramMessage(env, chatId, `⚠️ ${escapeHtml(res.error ?? "Ошибка ответа модели.")}`, {
      fetcher,
    });
    return;
  }
  const header = `<b>💬 ${escapeHtml(res.modelId ?? "model")}</b>\n`;
  await sendTelegramMessage(env, chatId, `${header}${escapeHtml(res.reply ?? "")}`, { fetcher });
}

export async function handleOwnerMessage(
  env: Env,
  message: TelegramMessage,
  fetcher: FetchLike = fetch
): Promise<void> {
  const chatId = message.chat.id;
  const rawText = message.text?.trim() ?? "";
  if (!rawText) {
    await sendTelegramMessage(
      env,
      chatId,
      "Отправьте текстовое описание задачи или используйте /help для списка команд.",
      { fetcher }
    );
    return;
  }

  const { cmd, args } = parseCommand(rawText);

  switch (cmd) {
    case "/start": {
      const greeting = [
        "<b>👋 Привет! Я автономный coding agent в Telegram.</b>",
        "",
        "Отправьте мне задачу обычным сообщением или через <code>/task &lt;описание&gt;</code> — я изучу репозиторий, составлю план, внесу изменения в отдельной ветке, запущу тесты (до 3 попыток исправления) и создам Pull Request.",
        "",
        formatHelpMessage(env),
      ].join("\n");
      await sendTelegramMessage(env, chatId, greeting, { fetcher });
      return;
    }

    case "/help": {
      await sendTelegramMessage(env, chatId, formatHelpMessage(env), { fetcher });
      return;
    }

    case "/repo": {
      const [{ active, allowed }, settings] = await Promise.all([
        getActiveRepo(env.DB, env),
        getBotSettings(env.DB, env),
      ]);

      if (args) {
        if (args.toLowerCase() === "reset") {
          await deleteBotSetting(env.DB, "selected_repo_alias");
          const first = allowed[0]!;
          await sendTelegramMessage(
            env,
            chatId,
            `♻️ Выбран репозиторий по умолчанию: <b>${escapeHtml(first.name)}</b> (<code>${escapeHtml(first.owner)}/${escapeHtml(first.repo)}</code>).`,
            { fetcher }
          );
          return;
        }
        const matched = findAllowedRepo(allowed, args);
        if (!matched) {
          const listHint = allowed
            .map((r, i) => `${i + 1}. <code>${escapeHtml(r.alias)}</code> — ${escapeHtml(r.name)} (<code>${escapeHtml(r.owner)}/${escapeHtml(r.repo)}</code>)`)
            .join("\n");
          await sendTelegramMessage(
            env,
            chatId,
            `⛔ Репозиторий <code>${escapeHtml(args)}</code> не найден в разрешённом списке (произвольные ссылки запрещены).\n\n<b>Доступные репозитории:</b>\n${listHint}`,
            { fetcher }
          );
          return;
        }
        await setBotSetting(env.DB, "selected_repo_alias", matched.alias);
        await sendTelegramMessage(
          env,
          chatId,
          `✅ Активный репозиторий переключён на <b>${escapeHtml(matched.name)}</b>:\n• <code>${escapeHtml(matched.owner)}/${escapeHtml(matched.repo)}</code> (ветка <code>${escapeHtml(matched.baseBranch)}</code>)\n\nНовые задачи будут запускаться в этом репозитории.`,
          { fetcher }
        );
        return;
      }

      const keyStatus = settings.hasCustomApiKey
        ? `установлен через Telegram (<code>${escapeHtml(settings.apiKeyHint ?? "••••")}</code>)`
        : "из секрета GitHub Actions / Worker";
      const repoLines = allowed.map((r, idx) => {
        const isCurrent =
          r.alias === active.alias && r.owner === active.owner && r.repo === active.repo;
        const badge = isCurrent ? " ✅ <i>(активен)</i>" : "";
        return `${idx + 1}. <code>${escapeHtml(r.alias)}</code> — <b>${escapeHtml(r.name)}</b> (<code>${escapeHtml(r.owner)}/${escapeHtml(r.repo)}</code>, <code>${escapeHtml(r.baseBranch)}</code>)${badge}`;
      });
      const repoMsg = [
        "<b>📦 Разрешённые репозитории и настройки</b>",
        ...repoLines,
        "",
        `• Модель кодинга: <code>${escapeHtml(settings.codingModelId)}</code>`,
        `• Модель общения: <code>${escapeHtml(settings.chatModelId)}</code>`,
        `• Режим обычных сообщений: <code>${settings.inputMode}</code>`,
        `• OpenRouter API-ключ: ${keyStatus}`,
        "",
        "Переключить: <code>/repo &lt;алиас или номер&gt;</code> (например <code>/repo rc</code> или <code>/repo airdrop</code>).",
        "🔒 Произвольные внешние репозитории по-прежнему заблокированы. Автослияние PR отключено.",
      ].join("\n");
      await sendTelegramMessage(env, chatId, repoMsg, { fetcher });
      return;
    }

    case "/status": {
      const active = await getActiveTask(env.DB);
      const queued = await countQueuedTasks(env.DB);
      const recent = await getRecentTasks(env.DB, 5);

      const lines: string[] = ["<b>📌 Текущее состояние</b>"];
      if (active) {
        lines.push("", "<b>Активная задача:</b>", formatTaskLine(active));
      } else {
        lines.push("• Активных задач сейчас нет.");
      }
      lines.push(`• В очереди: <b>${queued}</b>`);

      if (recent.length > 0) {
        lines.push("", "<b>Последние задачи:</b>");
        for (const t of recent) {
          lines.push("", formatTaskLine(t));
        }
      }
      await sendTelegramMessage(env, chatId, lines.join("\n"), { fetcher });
      return;
    }

    case "/logs": {
      let target = args ? await getTaskById(env.DB, args) : await getActiveTask(env.DB);
      if (!target && !args) {
        const recent = await getRecentTasks(env.DB, 1);
        target = recent[0] ?? null;
      }
      if (!target) {
        await sendTelegramMessage(env, chatId, "Задачи не найдены.", { fetcher });
        return;
      }
      const events = await getTaskEvents(env.DB, target.task_id, 25);
      await sendTelegramMessage(env, chatId, formatLogsMessage(target, events), { fetcher });
      return;
    }

    case "/usage": {
      const today = utcToday();
      const [usage, totals, settings] = await Promise.all([
        getDailyUsage(env.DB, today),
        getTotalUsageStats(env.DB),
        getBotSettings(env.DB, env),
      ]);
      const msg = formatUsageMessage(usage, totals, {
        openrouterDaily: getIntLimit(env.OPENROUTER_DAILY_LIMIT, 45),
        maxDailyRuns: getIntLimit(env.MAX_DAILY_WORKFLOW_RUNS, 10),
        codingModelId: settings.codingModelId,
        chatModelId: settings.chatModelId,
      });
      await sendTelegramMessage(env, chatId, msg, { fetcher });
      return;
    }

    case "/cancel": {
      let target = args ? await getTaskById(env.DB, args) : await getActiveTask(env.DB);
      if (!target && !args) {
        const recent = await getRecentTasks(env.DB, 5);
        target = recent.find((t) => t.status === "QUEUED" || t.status === "WAITING_FOR_QUOTA") ?? null;
      }
      if (!target) {
        await sendTelegramMessage(env, chatId, "Нет активных или ожидающих задач для отмены.", {
          fetcher,
        });
        return;
      }
      if (target.status === "PR_CREATED" || target.status === "FAILED" || target.status === "CANCELLED") {
        await sendTelegramMessage(
          env,
          chatId,
          `Задача <code>${escapeHtml(target.task_id)}</code> уже завершена (${target.status}).`,
          { fetcher }
        );
        return;
      }

      const cancelled = await cancelTaskInDb(env.DB, target.task_id);
      let ghaMsg = "";
      if (target.github_run_id) {
        const ok = await cancelGitHubWorkflowRun(env, target.github_run_id, fetcher);
        ghaMsg = ok
          ? "\nСигнал отмены отправлен в GitHub Actions."
          : "\nНе удалось отменить run в GitHub Actions (возможно, он уже завершился).";
      }

      await sendTelegramMessage(
        env,
        chatId,
        `🛑 Задача <code>${escapeHtml(cancelled?.task_id ?? target.task_id)}</code> отменена. Базовая ветка <code>${escapeHtml(target.base_branch)}</code> (<code>${escapeHtml(target.repo_owner)}/${escapeHtml(target.repo_name)}</code>) не затронута.${ghaMsg}`,
        { fetcher }
      );
      return;
    }

    case "/retry": {
      let target = args ? await getTaskById(env.DB, args) : null;
      if (!target && !args) {
        const recent = await getRecentTasks(env.DB, 10);
        target =
          recent.find((t) => t.status === "FAILED" || t.status === "WAITING_FOR_QUOTA") ?? null;
      }
      if (!target) {
        await sendTelegramMessage(
          env,
          chatId,
          "Не найдено задач со статусом FAILED или WAITING_FOR_QUOTA для повторного запуска.",
          { fetcher }
        );
        return;
      }
      if (target.status !== "FAILED" && target.status !== "WAITING_FOR_QUOTA") {
        await sendTelegramMessage(
          env,
          chatId,
          `Повторный запуск возможен только для задач со статусом FAILED или WAITING_FOR_QUOTA (текущий: ${target.status}).`,
          { fetcher }
        );
        return;
      }

      const retried = await requeueTaskForRetry(env.DB, target.task_id);
      if (!retried) {
        await sendTelegramMessage(env, chatId, "Не удалось поставить задачу на повтор.", { fetcher });
        return;
      }

      const active = await getActiveTask(env.DB);
      if (active) {
        await sendTelegramMessage(
          env,
          chatId,
          `🔄 Задача <code>${escapeHtml(retried.task_id)}</code> поставлена в очередь (повтор #${retried.retry_count}). Сейчас выполняется <code>${escapeHtml(active.task_id)}</code>.`,
          { fetcher }
        );
        return;
      }

      const outcome = await tryDispatchTask(env, retried, fetcher);
      const reply = outcome.ok
        ? `🔄 Задача <code>${escapeHtml(retried.task_id)}</code> перезапущена (повтор #${retried.retry_count}) и передана в GitHub Actions.`
        : `⚠️ Повтор #${retried.retry_count} для <code>${escapeHtml(retried.task_id)}</code> не запущен: ${escapeHtml(outcome.message)}`;
      await sendTelegramMessage(env, chatId, reply, { fetcher });
      return;
    }

    case "/model": {
      const settings = await getBotSettings(env.DB, env);
      if (!args) {
        const msg = [
          "<b>🧠 Выбранные модели OpenRouter</b>",
          `• Кодинг (<code>/task</code>): <code>${escapeHtml(settings.codingModelId)}</code>`,
          `• Общение (<code>/chat</code>): <code>${escapeHtml(settings.chatModelId)}</code>`,
          `• Режим обычных сообщений: <code>${settings.inputMode}</code>`,
          "",
          "<b>Как изменить:</b>",
          "• <code>/model &lt;model_id&gt;</code> — задать модель сразу для кодинга и общения",
          "• <code>/model coding &lt;model_id&gt;</code> — только для кодинга",
          "• <code>/model chat &lt;model_id&gt;</code> — только для общения",
          "• <code>/model reset</code> — сбросить к настройкам по умолчанию",
          "• <code>/models</code> — показать актуальные бесплатные модели OpenRouter",
        ].join("\n");
        await sendTelegramMessage(env, chatId, msg, { fetcher });
        return;
      }

      if (args.toLowerCase() === "reset") {
        await deleteBotSetting(env.DB, "coding_model_id");
        await deleteBotSetting(env.DB, "chat_model_id");
        const fallback = env.MODEL_ID?.trim() || "openrouter/free";
        await sendTelegramMessage(
          env,
          chatId,
          `♻️ Модели сброшены на значение по умолчанию: <code>${escapeHtml(fallback)}</code>.`,
          { fetcher }
        );
        return;
      }

      const parts = args.split(/\s+/).filter(Boolean);
      let target: "both" | "coding" | "chat" = "both";
      let modelId = "";
      if (parts.length >= 2 && ["coding", "code", "chat"].includes(parts[0]!.toLowerCase())) {
        const scope = parts[0]!.toLowerCase();
        target = scope === "chat" ? "chat" : "coding";
        modelId = parts[1]!;
      } else if (parts.length === 1) {
        modelId = parts[0]!;
      } else {
        await sendTelegramMessage(
          env,
          chatId,
          "Некорректный формат. Используйте <code>/model &lt;id&gt;</code>, <code>/model coding &lt;id&gt;</code> или <code>/model chat &lt;id&gt;</code>.",
          { fetcher }
        );
        return;
      }

      if (!isValidModelId(modelId)) {
        await sendTelegramMessage(
          env,
          chatId,
          "Некорректный ID модели. Допустимы символы A-Z, a-z, 0-9, '.', '_', '-', ':', '/'.",
          { fetcher }
        );
        return;
      }

      if (target === "both" || target === "coding") {
        await setBotSetting(env.DB, "coding_model_id", modelId);
      }
      if (target === "both" || target === "chat") {
        await setBotSetting(env.DB, "chat_model_id", modelId);
      }

      const scopeLabel =
        target === "both" ? "кодинга и общения" : target === "coding" ? "кодинга" : "общения";
      const warning = isFreeModelId(modelId)
        ? ""
        : "\n\n⚠️ Модель не имеет суффикса <code>:free</code>. При использовании собственного ключа OpenRouter возможен расход баланса (без платных списаний на нулевом аккаунте).";
      await sendTelegramMessage(
        env,
        chatId,
        `✅ Модель для ${scopeLabel} обновлена: <code>${escapeHtml(modelId)}</code>${warning}`,
        { fetcher }
      );
      return;
    }

    case "/models": {
      const res = await fetchOpenRouterFreeModels(env, fetcher);
      if (!res.ok) {
        await sendTelegramMessage(env, chatId, `⚠️ ${escapeHtml(res.error)}`, { fetcher });
        return;
      }
      if (res.models.length === 0) {
        await sendTelegramMessage(env, chatId, "Бесплатные модели в каталоге OpenRouter не найдены.", {
          fetcher,
        });
        return;
      }
      const lines = [
        "<b>🆓 Бесплатные модели OpenRouter (нажмите на ID, чтобы скопировать):</b>",
        "",
        ...res.models.map((m) => {
          const ctx = m.contextLength ? ` (${Math.round(m.contextLength / 1000)}k ctx)` : "";
          return `• <code>${escapeHtml(m.id)}</code>${ctx}`;
        }),
        "",
        "Выбрать: <code>/model &lt;id&gt;</code> или раздельно <code>/model coding &lt;id&gt;</code> / <code>/model chat &lt;id&gt;</code>.",
      ];
      await sendTelegramMessage(env, chatId, lines.join("\n"), { fetcher });
      return;
    }

    case "/mode": {
      const settings = await getBotSettings(env.DB, env);
      if (!args) {
        await sendTelegramMessage(
          env,
          chatId,
          `Текущий режим обычных сообщений: <code>${settings.inputMode}</code>.\n• <code>/mode code</code> — обычные сообщения создают задачи кодинга\n• <code>/mode chat</code> — обычные сообщения идут модели общения`,
          { fetcher }
        );
        return;
      }
      const next = args.toLowerCase();
      if (next !== "code" && next !== "chat") {
        await sendTelegramMessage(env, chatId, "Допустимые режимы: <code>code</code> или <code>chat</code>.", {
          fetcher,
        });
        return;
      }
      await setBotSetting(env.DB, "input_mode", next);
      const label = next === "chat" ? "общения (модель чата)" : "кодинга (задачи в GitHub Actions)";
      await sendTelegramMessage(env, chatId, `✅ Обычные сообщения теперь направляются в режим <b>${label}</b>.`, {
        fetcher,
      });
      return;
    }

    case "/setkey":
    case "/apikey": {
      const settings = await getBotSettings(env.DB, env);
      if (!args) {
        const status = settings.hasCustomApiKey
          ? `Установлен через Telegram: <code>${escapeHtml(settings.apiKeyHint ?? "••••")}</code>`
          : "Используется ключ из секретов GitHub Actions / Worker (если задан).";
        await sendTelegramMessage(
          env,
          chatId,
          [
            "<b>🔑 Управление API-ключом OpenRouter</b>",
            status,
            "",
            "• <code>/setkey sk-or-v1-...</code> — зашифровать и сохранить ключ (исходное сообщение в чате будет автоматически удалено)",
            "• <code>/setkey reset</code> — удалить сохранённый в D1 ключ",
          ].join("\n"),
          { fetcher }
        );
        return;
      }

      // Always try to delete the message containing the plaintext API key from chat history
      await deleteTelegramMessage(env, chatId, message.message_id, fetcher);

      if (args.toLowerCase() === "reset" || args.toLowerCase() === "clear") {
        await clearEncryptedApiKey(env.DB);
        await sendTelegramMessage(
          env,
          chatId,
          "♻️ Пользовательский API-ключ удалён из D1. Используется секрет окружения по умолчанию.",
          { fetcher }
        );
        return;
      }

      const candidate = args.trim();
      if (candidate.length < 16 || /\s/.test(candidate)) {
        await sendTelegramMessage(
          env,
          chatId,
          "⛔ Некорректный формат API-ключа (ожидается строка без пробелов длиной от 16 символов).",
          { fetcher }
        );
        return;
      }

      const hint = await saveEncryptedApiKey(env.DB, env, candidate);
      await sendTelegramMessage(
        env,
        chatId,
        `🔐 API-ключ OpenRouter зашифрован (AES-256-GCM) и сохранён: <code>${escapeHtml(hint)}</code>.\nОн будет использоваться для <code>/chat</code> и новых запусков coding agent.`,
        { fetcher }
      );
      return;
    }

    case "/chat": {
      if (!args || args.length < 2) {
        await sendTelegramMessage(
          env,
          chatId,
          "Напишите вопрос после команды. Пример: <code>/chat объясни паттерн Circuit Breaker</code>",
          { fetcher }
        );
        return;
      }
      await handleChatTurn(env, chatId, args, fetcher);
      return;
    }

    case "/task":
    case "": {
      if (cmd === "") {
        const settings = await getBotSettings(env.DB, env);
        if (settings.inputMode === "chat") {
          await handleChatTurn(env, chatId, rawText, fetcher);
          return;
        }
      }
      const prompt = cmd === "/task" ? args : rawText;
      if (!prompt || prompt.length < 5) {
        await sendTelegramMessage(
          env,
          chatId,
          "Опишите задачу подробнее (минимум 5 символов). Пример: <code>/task добавь валидацию email и unit-тесты</code>",
          { fetcher }
        );
        return;
      }
      if (prompt.length > 3500) {
        await sendTelegramMessage(
          env,
          chatId,
          "Описание задачи слишком длинное (максимум 3500 символов).",
          { fetcher }
        );
        return;
      }

      const { active: activeRepo, allowed } = await getActiveRepo(env.DB, env);
      const repoViolation = detectDisallowedRepoUrl(prompt, allowed);
      if (repoViolation) {
        await sendTelegramMessage(env, chatId, `⛔ ${escapeHtml(repoViolation)}`, { fetcher });
        return;
      }

      const maxQueue = getIntLimit(env.MAX_QUEUE_SIZE, 5);
      const queuedCount = await countQueuedTasks(env.DB);
      if (queuedCount >= maxQueue) {
        await sendTelegramMessage(
          env,
          chatId,
          `⏳ Очередь переполнена (${queuedCount}/${maxQueue}). Дождитесь завершения текущих задач или отмените лишние через /cancel.`,
          { fetcher }
        );
        return;
      }

      const task = await createTask(
        env.DB,
        {
          taskId: generateTaskId(),
          prompt,
          repoOwner: activeRepo.owner,
          repoName: activeRepo.repo,
          baseBranch: activeRepo.baseBranch,
        },
        env
      );

      const active = await getActiveTask(env.DB);
      if (active) {
        await sendTelegramMessage(
          env,
          chatId,
          `🕒 Задача <code>${escapeHtml(task.task_id)}</code> добавлена в очередь (<b>${escapeHtml(activeRepo.name)}</b>: <code>${escapeHtml(activeRepo.owner)}/${escapeHtml(activeRepo.repo)}</code>).\nСейчас выполняется <code>${escapeHtml(active.task_id)}</code>; новая задача запустится автоматически после завершения текущей.`,
          { fetcher }
        );
        return;
      }

      const outcome = await tryDispatchTask(env, task, fetcher);
      if (outcome.ok) {
        await sendTelegramMessage(
          env,
          chatId,
          `🚀 Задача <code>${escapeHtml(task.task_id)}</code> принята и запущена в GitHub Actions.\nПроект: <b>${escapeHtml(activeRepo.name)}</b> (<code>${escapeHtml(activeRepo.owner)}/${escapeHtml(activeRepo.repo)}</code>)\nСтатус: /status`,
          { fetcher }
        );
      } else if (outcome.status === "QUEUED_BUSY") {
        await sendTelegramMessage(
          env,
          chatId,
          `🕒 Задача <code>${escapeHtml(task.task_id)}</code> поставлена в очередь, так как агент занят.`,
          { fetcher }
        );
      } else {
        await sendTelegramMessage(
          env,
          chatId,
          `⏳ Задача <code>${escapeHtml(task.task_id)}</code> не запущена: ${escapeHtml(outcome.message)}`,
          { fetcher }
        );
      }
      return;
    }

    default: {
      await sendTelegramMessage(
        env,
        chatId,
        `Неизвестная команда <code>${escapeHtml(cmd)}</code>. Используйте /help.`,
        { fetcher }
      );
    }
  }
}

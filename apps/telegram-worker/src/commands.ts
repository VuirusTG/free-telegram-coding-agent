import {
  cancelTaskInDb,
  clearChatHistory,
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
  setBotSetting,
  utcToday,
} from "./db";
import { cancelGitHubWorkflowRun, tryDispatchTask } from "./github";
import { fetchProviderModels, getProviderDailyLimit, sendOpenRouterChat } from "./openrouter";
import {
  clearProviderApiKey,
  FREE_CODING_PRESETS,
  findModelPreset,
  isValidCustomBaseUrl,
  normalizeProviderId,
  resolveModelInput,
  resolveProviderApiKey,
  resolveProviderConfig,
  saveProviderApiKey,
  type ProviderId,
} from "./providers";
import { detectDisallowedRepoUrl, findAllowedRepo, getActiveRepo } from "./repos";
import {
  getIntLimit,
  isFreeModelId,
  isValidModelId,
} from "./security";
import {
  answerCallbackQuery,
  deleteTelegramMessage,
  escapeHtml,
  formatHelpMessage,
  formatLogsMessage,
  formatTaskLine,
  formatUsageMessage,
  sendTelegramMessage,
  type InlineKeyboardMarkup,
} from "./telegram";
import type { Env, FetchLike, TelegramCallbackQuery, TelegramMessage } from "./types";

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
  const res = await sendOpenRouterChat(env, prompt, fetcher, chatId);
  if (!res.ok) {
    await sendTelegramMessage(env, chatId, `⚠️ ${escapeHtml(res.error ?? "Ошибка ответа модели.")}`, {
      fetcher,
    });
    return;
  }
  const title = res.providerName
    ? `${res.providerName}: ${res.modelId ?? "model"}`
    : (res.modelId ?? "model");
  const header = `<b>💬 ${escapeHtml(title)}</b>\n`;
  await sendTelegramMessage(env, chatId, `${header}${escapeHtml(res.reply ?? "")}`, { fetcher });
}

function buildModelKeyboard(scope: "both" | "coding" | "chat" = "both"): InlineKeyboardMarkup {
  const scopeTag = scope === "coding" ? "code" : scope === "chat" ? "chat" : "both";
  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: scope === "both" ? "✓ Оба режима" : "Оба режима", callback_data: "mdl:scope:both" },
      { text: scope === "coding" ? "✓ Кодинг" : "Кодинг", callback_data: "mdl:scope:coding" },
      { text: scope === "chat" ? "✓ Общение" : "Общение", callback_data: "mdl:scope:chat" },
    ],
  ];
  for (let i = 0; i < FREE_CODING_PRESETS.length; i += 2) {
    const row: Array<{ text: string; callback_data: string }> = [];
    for (const preset of FREE_CODING_PRESETS.slice(i, i + 2)) {
      row.push({
        text: preset.label.replace(" (:free)", ""),
        callback_data: `mdl:set:${scopeTag}:${preset.key}`,
      });
    }
    rows.push(row);
  }
  return { inline_keyboard: rows };
}

async function applyModelSelection(
  env: Env,
  scope: "both" | "coding" | "chat",
  rawInput: string
): Promise<{ ok: true; modelId: string; message: string } | { ok: false; error: string }> {
  const settings = await getBotSettings(env.DB, env);
  const resolved = resolveModelInput(rawInput);
  if (!isValidModelId(resolved)) {
    return {
      ok: false,
      error: "Некорректный ID модели. Допустимы символы A-Z, a-z, 0-9, '.', '_', '-', ':', '/'.",
    };
  }

  if (scope === "both" || scope === "coding") {
    await setBotSetting(env.DB, "coding_model_id", resolved);
  }
  if (scope === "both" || scope === "chat") {
    await setBotSetting(env.DB, "chat_model_id", resolved);
  }

  const scopeLabel =
    scope === "both" ? "кодинга и общения" : scope === "coding" ? "кодинга" : "общения";
  const activeProv = scope === "chat" ? settings.chatProvider : settings.codingProvider;
  const warning =
    activeProv === "openrouter" && !isFreeModelId(resolved)
      ? "\n\n⚠️ Модель не имеет суффикса <code>:free</code>. На OpenRouter возможен расход баланса (на нулевом аккаунте запросы будут отклонены)."
      : "";

  return {
    ok: true,
    modelId: resolved,
    message: `✅ Модель для ${scopeLabel} обновлена: <code>${escapeHtml(resolved)}</code>${warning}`,
  };
}

export async function handleCallbackQuery(
  env: Env,
  query: TelegramCallbackQuery,
  fetcher: FetchLike = fetch
): Promise<void> {
  const data = query.data?.trim() ?? "";
  const chatId = query.message?.chat.id ?? query.from.id;

  if (data.startsWith("mdl:scope:")) {
    const rawScope = data.slice("mdl:scope:".length);
    const scope: "both" | "coding" | "chat" =
      rawScope === "coding" ? "coding" : rawScope === "chat" ? "chat" : "both";
    const scopeLabel =
      scope === "both" ? "кодинга и общения" : scope === "coding" ? "кодинга" : "общения";
    await answerCallbackQuery(env, query.id, `Режим выбора: ${scopeLabel}`, fetcher);
    await sendTelegramMessage(
      env,
      chatId,
      `Выберите модель для <b>${scopeLabel}</b> нажатием на кнопку:`,
      { replyMarkup: buildModelKeyboard(scope), fetcher }
    );
    return;
  }

  if (data.startsWith("mdl:set:")) {
    const parts = data.split(":");
    const rawScope = parts[2] ?? "both";
    const presetKey = parts[3] ?? "";
    const scope: "both" | "coding" | "chat" =
      rawScope === "code" || rawScope === "coding"
        ? "coding"
        : rawScope === "chat"
          ? "chat"
          : "both";
    const preset = findModelPreset(presetKey);
    if (!preset) {
      await answerCallbackQuery(env, query.id, "Пресет не найден", fetcher);
      return;
    }
    const res = await applyModelSelection(env, scope, preset.id);
    if (!res.ok) {
      await answerCallbackQuery(env, query.id, res.error, fetcher);
      return;
    }
    await answerCallbackQuery(env, query.id, `Выбрано: ${preset.label}`, fetcher);
    await sendTelegramMessage(env, chatId, res.message, { fetcher });
    return;
  }

  await answerCallbackQuery(env, query.id, "Неизвестное действие", fetcher);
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

      const keyInfo = await resolveProviderApiKey(env.DB, env, settings.codingProvider);
      const codingProv = resolveProviderConfig(settings.codingProvider, settings.customBaseUrl, env);
      const keyStatus =
        keyInfo.source === "telegram"
          ? `установлен через Telegram (<code>${escapeHtml(keyInfo.hint ?? "••••")}</code>)`
          : keyInfo.source === "env"
            ? "из секрета GitHub Actions / Worker"
            : "не задан";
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
        `• Поставщик (кодинг / чат): <code>${escapeHtml(codingProv.displayName)}</code> / <code>${escapeHtml(settings.chatProvider)}</code>`,
        `• Модель кодинга: <code>${escapeHtml(settings.codingModelId)}</code>`,
        `• Модель общения: <code>${escapeHtml(settings.chatModelId)}</code>`,
        `• Режим обычных сообщений: <code>${settings.inputMode}</code>`,
        `• Ключ (${escapeHtml(settings.codingProvider)}): ${keyStatus}`,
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
        openrouterDaily: getProviderDailyLimit(env, settings.codingProvider),
        maxDailyRuns: getIntLimit(env.MAX_DAILY_WORKFLOW_RUNS, 10),
        codingModelId: settings.codingModelId,
        chatModelId: settings.chatModelId,
        codingProvider: settings.codingProvider,
        chatProvider: settings.chatProvider,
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

    case "/provider": {
      const settings = await getBotSettings(env.DB, env);
      const [orKey, amKey, cuKey] = await Promise.all([
        resolveProviderApiKey(env.DB, env, "openrouter"),
        resolveProviderApiKey(env.DB, env, "anymodel"),
        resolveProviderApiKey(env.DB, env, "custom"),
      ]);

      const fmtKey = (k: { source: string; hint: string | null }) =>
        k.source === "none" ? "не задан" : `<code>${escapeHtml(k.hint ?? "••••")}</code> (${k.source})`;

      if (!args) {
        const codingCfg = resolveProviderConfig(settings.codingProvider, settings.customBaseUrl, env);
        const chatCfg = resolveProviderConfig(settings.chatProvider, settings.customBaseUrl, env);
        await sendTelegramMessage(
          env,
          chatId,
          [
            "<b>🔌 Поставщики ИИ-API</b>",
            `• Кодинг: <b>${escapeHtml(codingCfg.displayName)}</b> (<code>${escapeHtml(codingCfg.baseUrl)}</code>)`,
            `• Общение: <b>${escapeHtml(chatCfg.displayName)}</b> (<code>${escapeHtml(chatCfg.baseUrl)}</code>)`,
            "",
            "<b>Доступные поставщики и ключи:</b>",
            `1. <code>openrouter</code> — OpenRouter (<code>https://openrouter.ai/api/v1</code>) — ключ: ${fmtKey(orKey)}`,
            `2. <code>anymodel</code> — AnyModel (<code>https://anymodel.org/v1</code>) — ключ: ${fmtKey(amKey)}`,
            `3. <code>custom</code> — Свой OpenAI-compatible URL${settings.customBaseUrl ? ` (<code>${escapeHtml(settings.customBaseUrl)}</code>)` : ""} — ключ: ${fmtKey(cuKey)}`,
            "",
            "<b>Команды:</b>",
            "• <code>/provider anymodel</code> — переключить кодинг и общение на AnyModel",
            "• <code>/provider openrouter</code> — переключить на OpenRouter",
            "• <code>/provider coding &lt;id&gt;</code> / <code>/provider chat &lt;id&gt;</code> — раздельно",
            "• <code>/provider custom https://.../v1</code> — свой HTTPS endpoint",
            "• <code>/setkey anymodel &lt;ключ&gt;</code> — задать ключ для AnyModel",
          ].join("\n"),
          { fetcher }
        );
        return;
      }

      if (args.toLowerCase() === "reset") {
        await deleteBotSetting(env.DB, "coding_provider");
        await deleteBotSetting(env.DB, "chat_provider");
        await deleteBotSetting(env.DB, "coding_model_id");
        await deleteBotSetting(env.DB, "chat_model_id");
        await sendTelegramMessage(
          env,
          chatId,
          "♻️ Поставщик сброшен на <code>openrouter</code> (модель по умолчанию: <code>openrouter/free</code>).",
          { fetcher }
        );
        return;
      }

      const parts = args.split(/\s+/).filter(Boolean);
      if (parts[0]?.toLowerCase() === "custom" && parts[1]) {
        const urlCheck = isValidCustomBaseUrl(parts[1]);
        if (!urlCheck.ok) {
          await sendTelegramMessage(env, chatId, `⛔ ${escapeHtml(urlCheck.error)}`, { fetcher });
          return;
        }
        await setBotSetting(env.DB, "custom_base_url", urlCheck.normalized);
        await setBotSetting(env.DB, "coding_provider", "custom");
        await setBotSetting(env.DB, "chat_provider", "custom");
        await sendTelegramMessage(
          env,
          chatId,
          `✅ Включён custom OpenAI-compatible endpoint: <code>${escapeHtml(urlCheck.normalized)}</code>.\nЗадайте ключ (<code>/setkey custom &lt;ключ&gt;</code>) и модель (<code>/model &lt;id&gt;</code>).`,
          { fetcher }
        );
        return;
      }

      let scope: "both" | "coding" | "chat" = "both";
      let provRaw = parts[0] ?? "";
      if (parts.length >= 2 && ["coding", "code", "chat"].includes(parts[0]!.toLowerCase())) {
        scope = parts[0]!.toLowerCase() === "chat" ? "chat" : "coding";
        provRaw = parts[1]!;
      }

      const provId = normalizeProviderId(provRaw);
      if (!provId) {
        await sendTelegramMessage(
          env,
          chatId,
          "⛔ Неизвестный поставщик. Доступны: <code>openrouter</code>, <code>anymodel</code>, <code>custom https://.../v1</code>.",
          { fetcher }
        );
        return;
      }

      if (provId === "custom" && !settings.customBaseUrl) {
        await sendTelegramMessage(
          env,
          chatId,
          "Сначала укажите HTTPS URL: <code>/provider custom https://example.com/v1</code>",
          { fetcher }
        );
        return;
      }

      if (scope === "both" || scope === "coding") {
        await setBotSetting(env.DB, "coding_provider", provId);
        if (provId !== "openrouter" && (settings.codingModelId === "openrouter/free" || settings.codingModelId.endsWith(":free"))) {
          await deleteBotSetting(env.DB, "coding_model_id");
        }
      }
      if (scope === "both" || scope === "chat") {
        await setBotSetting(env.DB, "chat_provider", provId);
        if (provId !== "openrouter" && (settings.chatModelId === "openrouter/free" || settings.chatModelId.endsWith(":free"))) {
          await deleteBotSetting(env.DB, "chat_model_id");
        }
      }

      const updatedSettings = await getBotSettings(env.DB, env);
      const cfg = resolveProviderConfig(provId, updatedSettings.customBaseUrl, env);
      const provKey = await resolveProviderApiKey(env.DB, env, provId);
      const scopeLabel = scope === "both" ? "кодинга и общения" : scope === "coding" ? "кодинга" : "общения";
      const keyNotice =
        provKey.source === "none"
          ? `\n⚠️ Для <b>${escapeHtml(cfg.displayName)}</b> ещё не задан ключ: <code>/setkey ${provId} &lt;ключ&gt;</code>`
          : `\n🔑 Ключ (${escapeHtml(provKey.hint ?? "••••")}) уже настроен.`;
      await sendTelegramMessage(
        env,
        chatId,
        `✅ Поставщик для ${scopeLabel} переключён на <b>${escapeHtml(cfg.displayName)}</b> (<code>${escapeHtml(cfg.baseUrl)}</code>).\nАктивная модель: <code>${escapeHtml(scope === "chat" ? updatedSettings.chatModelId : updatedSettings.codingModelId)}</code>\nСписок моделей: /models${keyNotice}`,
        { fetcher }
      );
      return;
    }

    case "/model": {
      const settings = await getBotSettings(env.DB, env);
      if (!args) {
        const presetLines = FREE_CODING_PRESETS.map(
          (p, idx) =>
            `${idx + 1}. <code>${escapeHtml(p.key)}</code> — <b>${escapeHtml(p.label)}</b>\n    <code>${escapeHtml(p.id)}</code> — ${escapeHtml(p.description)}`
        );
        const msg = [
          "<b>🧠 Выбранные модели и поставщики</b>",
          `• Кодинг (<code>/task</code>): <code>${escapeHtml(settings.codingProvider)}</code> / <code>${escapeHtml(settings.codingModelId)}</code>`,
          `• Общение (<code>/chat</code>): <code>${escapeHtml(settings.chatProvider)}</code> / <code>${escapeHtml(settings.chatModelId)}</code>`,
          `• Режим обычных сообщений: <code>${settings.inputMode}</code>`,
          "",
          "<b>Быстрые пресеты бесплатных моделей (можно нажать кнопку ниже или ввести алиас/номер):</b>",
          ...presetLines,
          "",
          "<b>Команды:</b>",
          "• <code>/model qwen3</code> или <code>/model coding r1</code> или <code>/model chat v3</code>",
          "• <code>/model &lt;любой_model_id&gt;</code> — указать произвольный ID",
          "• <code>/model reset</code> — сбросить к настройкам по умолчанию",
          "• <code>/models</code> — проверить живой каталог активного поставщика",
        ].join("\n");
        await sendTelegramMessage(env, chatId, msg, {
          replyMarkup: buildModelKeyboard("both"),
          fetcher,
        });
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
      let modelInput = "";
      if (parts.length >= 2 && ["coding", "code", "chat"].includes(parts[0]!.toLowerCase())) {
        const scope = parts[0]!.toLowerCase();
        target = scope === "chat" ? "chat" : "coding";
        modelInput = parts[1]!;
      } else if (parts.length === 1) {
        modelInput = parts[0]!;
      } else {
        await sendTelegramMessage(
          env,
          chatId,
          "Некорректный формат. Используйте <code>/model &lt;id|алиас&gt;</code>, <code>/model coding &lt;id|алиас&gt;</code> или <code>/model chat &lt;id|алиас&gt;</code>.",
          { fetcher }
        );
        return;
      }

      const applied = await applyModelSelection(env, target, modelInput);
      if (!applied.ok) {
        await sendTelegramMessage(env, chatId, applied.error, { fetcher });
        return;
      }
      await sendTelegramMessage(env, chatId, applied.message, { fetcher });
      return;
    }

    case "/models": {
      const settings = await getBotSettings(env.DB, env);
      const provOverride = args ? normalizeProviderId(args) ?? undefined : undefined;
      const targetProv = provOverride ?? settings.chatProvider;
      const res = await fetchProviderModels(env, provOverride, fetcher);

      if (targetProv === "openrouter") {
        const liveIds = res.ok ? new Set(res.models.map((m) => m.id)) : null;
        const presetLines = FREE_CODING_PRESETS.map((p, idx) => {
          const status = liveIds
            ? liveIds.has(p.id)
              ? "🟢"
              : "⚪"
            : "🔹";
          return `${idx + 1}. ${status} <b>${escapeHtml(p.label)}</b> — <code>${escapeHtml(p.id)}</code>\n    <i>${escapeHtml(p.description)}</i>`;
        });
        const extraLive = res.ok
          ? res.models
              .filter((m) => !FREE_CODING_PRESETS.some((p) => p.id === m.id))
              .slice(0, 12)
              .map((m) => {
                const ctx = m.contextLength ? ` (${Math.round(m.contextLength / 1000)}k ctx)` : "";
                return `• <code>${escapeHtml(m.id)}</code>${ctx}`;
              })
          : [];
        const lines = [
          "<b>🆓 Бесплатные модели OpenRouter для кодинга и чата:</b>",
          liveIds
            ? "<i>🟢 подтверждена в живом каталоге сейчас, ⚪ может временно отсутствовать/ротироваться</i>"
            : "<i>Каталог OpenRouter временно не ответил — показаны быстрые пресеты (нажмите кнопку ниже):</i>",
          "",
          ...presetLines,
        ];
        if (extraLive.length > 0) {
          lines.push("", "<b>Другие доступные :free модели сейчас:</b>", ...extraLive);
        }
        lines.push("", "Нажмите кнопку ниже или введите <code>/model &lt;алиас|id&gt;</code>.");
        await sendTelegramMessage(env, chatId, lines.join("\n"), {
          replyMarkup: buildModelKeyboard("both"),
          fetcher,
        });
        return;
      }

      if (!res.ok) {
        await sendTelegramMessage(env, chatId, `⚠️ ${escapeHtml(res.error)}`, { fetcher });
        return;
      }
      if (res.models.length === 0) {
        await sendTelegramMessage(
          env,
          chatId,
          `Модели в каталоге ${escapeHtml(res.providerName)} не найдены.`,
          { fetcher }
        );
        return;
      }
      const lines = [
        `<b>🧠 Доступные модели ${escapeHtml(res.providerName)} (топ ${res.models.length}, нажмите на ID):</b>`,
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
        const [orKey, amKey, cuKey] = await Promise.all([
          resolveProviderApiKey(env.DB, env, "openrouter"),
          resolveProviderApiKey(env.DB, env, "anymodel"),
          resolveProviderApiKey(env.DB, env, "custom"),
        ]);
        const fmt = (k: { source: string; hint: string | null }) =>
          k.source === "none" ? "не задан" : `<code>${escapeHtml(k.hint ?? "••••")}</code> (${k.source})`;
        await sendTelegramMessage(
          env,
          chatId,
          [
            "<b>🔑 Управление API-ключами</b>",
            `• Активный поставщик кодинга: <code>${escapeHtml(settings.codingProvider)}</code>`,
            `• <code>openrouter</code>: ${fmt(orKey)}`,
            `• <code>anymodel</code>: ${fmt(amKey)}`,
            `• <code>custom</code>: ${fmt(cuKey)}`,
            "",
            "<b>Команды:</b>",
            `• <code>/setkey &lt;ключ&gt;</code> — сохранить ключ для активного поставщика (<code>${escapeHtml(settings.codingProvider)}</code>)`,
            "• <code>/setkey anymodel &lt;ключ&gt;</code> — сохранить ключ для AnyModel",
            "• <code>/setkey openrouter &lt;ключ&gt;</code> — сохранить ключ для OpenRouter",
            "• <code>/setkey reset</code> или <code>/setkey anymodel reset</code> — удалить ключ из D1",
            "<i>Исходное сообщение с ключом автоматически удаляется из чата.</i>",
          ].join("\n"),
          { fetcher }
        );
        return;
      }

      // Always try to delete the message containing the plaintext API key from chat history
      await deleteTelegramMessage(env, chatId, message.message_id, fetcher);

      const parts = args.trim().split(/\s+/).filter(Boolean);
      let targetProvider: ProviderId = settings.codingProvider;
      let keyValue = parts[0] ?? "";
      const explicitProv = parts.length >= 2 ? normalizeProviderId(parts[0]!) : null;
      if (explicitProv) {
        targetProvider = explicitProv;
        keyValue = parts.slice(1).join(" ");
      }

      if (keyValue.toLowerCase() === "reset" || keyValue.toLowerCase() === "clear") {
        await clearProviderApiKey(env.DB, targetProvider);
        await sendTelegramMessage(
          env,
          chatId,
          `♻️ Пользовательский API-ключ для <code>${escapeHtml(targetProvider)}</code> удалён из D1.`,
          { fetcher }
        );
        return;
      }

      const candidate = keyValue.trim();
      if (candidate.length < 16 || /\s/.test(candidate)) {
        await sendTelegramMessage(
          env,
          chatId,
          "⛔ Некорректный формат API-ключа (ожидается строка без пробелов длиной от 16 символов).",
          { fetcher }
        );
        return;
      }

      const hint = await saveProviderApiKey(env.DB, env, targetProvider, candidate);
      await sendTelegramMessage(
        env,
        chatId,
        `🔐 API-ключ для <code>${escapeHtml(targetProvider)}</code> зашифрован (AES-256-GCM) и сохранён: <code>${escapeHtml(hint)}</code>.\nОн будет использоваться для <code>/chat</code> и новых запусков coding agent при выбранном <code>${escapeHtml(targetProvider)}</code>.`,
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

    case "/clear":
    case "/newchat":
    case "/forget": {
      const deleted = await clearChatHistory(env.DB, String(chatId));
      await sendTelegramMessage(
        env,
        chatId,
        `🧹 Память диалога очищена (удалено сообщений: ${deleted}). Начинаем новый контекст!`,
        { fetcher }
      );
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

import { randomBytes } from "node:crypto";
import type { AnswerEvent, CreatePromptRequest, PromptOption, PromptStatus, TgMessage, TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { callTelegram, type HubContext } from "./context.ts";
import { baseEvent, extractFiles, type Classified } from "./events.ts";
import { botThread, requireGroupChat } from "./groups.ts";
import { HttpError } from "./http.ts";
import { checkOutboundChat, numericChatId, requireText } from "./outbound.ts";
import { recordSentMessages } from "./queue.ts";
import { hasRole, promptCallbackData } from "./router.ts";
import type { PromptRow, StoredOption } from "./store.ts";

/** Texts shown to Telegram users by the hub itself. */
export const UI_TEXT = {
  unavailable: "This action is no longer available.",
  expired: "This question has expired.",
  alreadyHandled: "Already handled.",
  changed: "This message has changed, please try again.",
  notAllowed: "Action not allowed.",
};

// Effects run after the database transaction commits (Telegram calls must not hold it open).
export type Effect = () => Promise<void>;

const MAX_OPTIONS = 100;

function isRows(options: PromptOption[] | PromptOption[][]): options is PromptOption[][] {
  return options.length > 0 && Array.isArray(options[0]);
}

function normalizeOptions(ctx: HubContext, botName: string, raw: unknown): StoredOption[][] {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "options must be a non-empty list");
  const typed = raw as PromptOption[] | PromptOption[][];
  const rows = isRows(typed) ? typed : typed.map((option) => [option]);
  const bot = ctx.bots.get(botName)!.config;
  let count = 0;
  const result = rows.map((row) => {
    if (!Array.isArray(row) || row.length === 0) throw new HttpError(400, "each options row must be a non-empty list");
    return row.map((option): StoredOption => {
      count++;
      if (typeof option !== "object" || option === null) throw new HttpError(400, "each option must be an object");
      if (typeof option.label !== "string" || option.label.trim() === "") throw new HttpError(400, "option label must be a non-empty string");
      if (option.role !== undefined && !bot.roles[option.role]) throw new HttpError(400, `unknown role "${option.role}" for bot ${botName}`);
      const stored: StoredOption = { label: option.label, value: typeof option.value === "string" ? option.value : option.label };
      if (option.terminal) stored.terminal = true;
      if (option.role) stored.role = option.role;
      if (typeof option.url === "string") stored.url = option.url;
      return stored;
    });
  });
  if (count > MAX_OPTIONS) throw new HttpError(400, `at most ${MAX_OPTIONS} options`);
  return result;
}

function keyboard(promptId: string, version: number, rows: StoredOption[][]) {
  let index = 0;
  return {
    inline_keyboard: rows.map((row) =>
      row.map((option) => {
        const current = index++;
        return option.url ? { text: option.label, url: option.url } : { text: option.label, callback_data: promptCallbackData(promptId, version, current) };
      }),
    ),
  };
}

const REMOVE_KEYBOARD = { inline_keyboard: [] };

function status(row: PromptRow): PromptStatus {
  return {
    promptId: row.id,
    status: row.status,
    kind: row.kind,
    mode: row.mode,
    chatId: row.chat_id,
    messageId: row.message_id,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

export async function createPrompt(ctx: HubContext, app: string, botName: string, body: Record<string, unknown>) {
  const request = body as unknown as CreatePromptRequest;
  const appConfig = ctx.config.apps.get(app)!;
  if (!appConfig.deliveryUrl) throw new HttpError(400, `app "${app}" has no deliveryUrl, so it cannot receive answers`);
  const bot = ctx.bots.get(botName)!.config;
  let chatId: unknown = request.chatId;
  if (request.group !== undefined) {
    if (request.chatId !== undefined) throw new HttpError(400, "give either chatId or group, not both");
    chatId = requireGroupChat(ctx, request.group);
  }
  if (typeof chatId !== "number" && typeof chatId !== "string") throw new HttpError(400, "chatId or group is required");
  chatId = numericChatId(chatId);
  checkOutboundChat(bot, chatId);
  requireText(request.text, "text");
  const mode = request.mode ?? "once";
  if (mode !== "once" && mode !== "persistent") throw new HttpError(400, 'mode must be "once" or "persistent"');
  if (request.role !== undefined && !bot.roles[request.role]) throw new HttpError(400, `unknown role "${request.role}" for bot ${botName}`);
  if ((request.input === undefined) === (request.options === undefined)) throw new HttpError(400, "set exactly one of `options` (buttons) or `input` (free text)");
  const { options } = ctx.config;
  const ttlSeconds = Math.min(request.ttlSeconds ?? options.promptTtlSeconds, options.maxPromptTtlSeconds);
  if (!(ttlSeconds > 0)) throw new HttpError(400, "ttlSeconds must be positive");

  const id = randomBytes(9).toString("base64url");
  const rows = request.options === undefined ? [] : normalizeOptions(ctx, botName, request.options);
  const replyMarkup =
    request.input === undefined
      ? keyboard(id, 1, rows)
      : { force_reply: true, ...(request.input.placeholder ? { input_field_placeholder: String(request.input.placeholder).slice(0, 64) } : {}) };
  const params: Record<string, unknown> = { chat_id: chatId, text: request.text, reply_markup: replyMarkup };
  if (request.parseMode) params.parse_mode = request.parseMode;
  const threadId = request.threadId ?? botThread(ctx, botName, chatId);
  if (threadId !== undefined) params.message_thread_id = threadId;
  if (request.silent) params.disable_notification = true;
  if (request.replyToMessageId !== undefined) params.reply_parameters = { message_id: request.replyToMessageId };

  const message = await callTelegram<TgMessage>(ctx, botName, "sendMessage", params, { retryFloodWait: true });
  const now = ctx.now();
  ctx.store.insertPrompt({
    id,
    app,
    bot: botName,
    chat_id: message.chat.id,
    thread_id: request.threadId ?? null,
    message_id: message.message_id,
    kind: request.input === undefined ? "buttons" : "text",
    mode,
    options: JSON.stringify(rows),
    role: request.role ?? null,
    metadata: request.metadata === undefined ? null : JSON.stringify(request.metadata),
    created_at: now,
    expires_at: now + ttlSeconds * 1000,
  });
  recordSentMessages(ctx, botName, app, message);
  return { promptId: id, messageId: message.message_id, chatId: message.chat.id, expiresAt: new Date(now + ttlSeconds * 1000).toISOString() };
}

function ownedPrompt(ctx: HubContext, app: string, id: string): PromptRow {
  const row = ctx.store.getPrompt(id);
  if (!row || row.app !== app) throw new HttpError(404, "prompt not found");
  return row;
}

export function getPrompt(ctx: HubContext, app: string, id: string): PromptStatus {
  return status(ownedPrompt(ctx, app, id));
}

/** Edits an open prompt's text and/or buttons. New buttons bump the version, so presses on the old ones are refused. */
export async function updatePrompt(ctx: HubContext, app: string, id: string, body: Record<string, unknown>): Promise<PromptStatus> {
  const row = ownedPrompt(ctx, app, id);
  if (row.status !== "open" || row.expires_at <= ctx.now()) throw new HttpError(409, "prompt is no longer open");
  if (body.text === undefined && body.options === undefined) throw new HttpError(400, "nothing to update: give `text` and/or `options`");
  if (body.options !== undefined && row.kind === "text") throw new HttpError(400, "a text prompt has no buttons");
  let markup: unknown;
  if (body.options !== undefined) {
    const rows = normalizeOptions(ctx, row.bot, body.options);
    const version = ctx.store.setPromptOptions(id, JSON.stringify(rows));
    markup = keyboard(id, version, rows);
  } else if (row.kind === "buttons") {
    markup = keyboard(id, row.version, JSON.parse(row.options) as StoredOption[][]);
  }
  const target = { chat_id: row.chat_id, message_id: row.message_id };
  if (body.text !== undefined) {
    requireText(body.text, "text");
    await callTelegram(ctx, row.bot, "editMessageText", {
      ...target,
      text: body.text,
      ...(body.parseMode ? { parse_mode: body.parseMode } : {}),
      ...(markup ? { reply_markup: markup } : {}),
    }, { retryFloodWait: true });
  } else {
    await callTelegram(ctx, row.bot, "editMessageReplyMarkup", { ...target, reply_markup: markup }, { retryFloodWait: true });
  }
  return status(ctx.store.getPrompt(id)!);
}

/** Closes an open prompt and removes its buttons, optionally replacing the text. */
export async function closePrompt(ctx: HubContext, app: string, id: string, body: Record<string, unknown>): Promise<PromptStatus> {
  const row = ownedPrompt(ctx, app, id);
  if (body.text !== undefined) requireText(body.text, "text");
  if (!ctx.store.closePrompt(id, "closed")) throw new HttpError(409, "prompt is no longer open");
  const target = { chat_id: row.chat_id, message_id: row.message_id };
  try {
    if (body.text !== undefined) {
      await callTelegram(ctx, row.bot, "editMessageText", { ...target, text: body.text, ...(body.parseMode ? { parse_mode: body.parseMode } : {}), reply_markup: REMOVE_KEYBOARD }, { retryFloodWait: true });
    } else if (row.kind === "buttons") {
      await callTelegram(ctx, row.bot, "editMessageReplyMarkup", { ...target, reply_markup: REMOVE_KEYBOARD }, { retryFloodWait: true });
    }
  } catch (error) {
    ctx.log.warn("prompt closed but its message could not be edited", { prompt: id, error });
  }
  return status(ctx.store.getPrompt(id)!);
}

export function answerCallback(ctx: HubContext, botName: string, callbackQueryId: string, text?: string): Effect {
  return async () => {
    try {
      await callTelegram(ctx, botName, "answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) }, { retryFloodWait: true });
    } catch (error) {
      ctx.log.warn("answerCallbackQuery failed", { bot: botName, error });
    }
  };
}

function answerEvent(
  ctx: HubContext,
  botName: string,
  update: TgUpdate,
  classified: Classified,
  row: PromptRow,
  fields: Pick<AnswerEvent, "kind" | "closed" | "files"> & Partial<Pick<AnswerEvent, "option" | "text" | "message">>,
): AnswerEvent {
  const event: AnswerEvent = { ...baseEvent(botName, update, classified, ctx.now()), type: "answer", promptId: row.id, promptMessageId: row.message_id, ...fields };
  if (row.metadata !== null) event.metadata = JSON.parse(row.metadata);
  return event;
}

function enqueueAnswer(ctx: HubContext, row: PromptRow, event: AnswerEvent): void {
  ctx.store.enqueue({ kind: "deliver", app: row.app, bot: row.bot, orderKey: `${row.app}:${row.bot}:${row.chat_id}`, payload: event, now: ctx.now() });
  ctx.metrics.eventsQueued++;
}

/**
 * Handles a press on a prompt button. Runs inside the ingest transaction; returns the Telegram
 * calls to make once it has committed. A terminal press closes the prompt with a conditional
 * update, so of two concurrent or repeated presses only the first produces an event.
 */
export function handlePromptPress(
  ctx: HubContext,
  botName: string,
  update: TgUpdate,
  classified: Classified,
  press: { promptId: string; version: number; index: number },
): Effect[] {
  const callback = update.callback_query!;
  const row = ctx.store.getPrompt(press.promptId);
  if (!row || row.bot !== botName || callback.message?.chat.id !== row.chat_id || callback.message.message_id !== row.message_id) {
    return [answerCallback(ctx, botName, callback.id, UI_TEXT.unavailable)];
  }
  const target = { chat_id: row.chat_id, message_id: row.message_id };
  const removeButtons: Effect = async () => {
    try {
      await callTelegram(ctx, botName, "editMessageReplyMarkup", { ...target, reply_markup: REMOVE_KEYBOARD }, { retryFloodWait: true });
    } catch (error) {
      ctx.log.debug("could not remove prompt buttons", { prompt: row.id, error });
    }
  };
  if (row.status === "open" && row.expires_at <= ctx.now()) {
    ctx.store.closePrompt(row.id, "expired");
    return [answerCallback(ctx, botName, callback.id, UI_TEXT.expired), removeButtons];
  }
  if (row.status === "expired") return [answerCallback(ctx, botName, callback.id, UI_TEXT.expired)];
  if (row.status === "closed") return [answerCallback(ctx, botName, callback.id, UI_TEXT.alreadyHandled)];
  if (press.version !== row.version) return [answerCallback(ctx, botName, callback.id, UI_TEXT.changed)];

  const option = (JSON.parse(row.options) as StoredOption[][]).flat()[press.index];
  if (!option || option.url) return [answerCallback(ctx, botName, callback.id, UI_TEXT.unavailable)];
  const bot = ctx.bots.get(botName)!.config;
  const sender = classified.from;
  if (!sender) {
    ctx.log.debug("prompt press refused: no sender", { bot: botName, prompt: row.id });
    ctx.metrics.updatesUnauthorized++;
    return [answerCallback(ctx, botName, callback.id, UI_TEXT.notAllowed)];
  }
  const userId = sender.id;
  if ((row.role && !hasRole(bot, row.role, userId)) || (option.role && !hasRole(bot, option.role, userId))) {
    ctx.log.debug("prompt press refused: missing role", { bot: botName, prompt: row.id, user: userId });
    ctx.metrics.updatesUnauthorized++;
    return [answerCallback(ctx, botName, callback.id, UI_TEXT.notAllowed)];
  }

  const terminal = row.mode === "once" || option.terminal === true;
  if (terminal && !ctx.store.closePrompt(row.id, "closed")) return [answerCallback(ctx, botName, callback.id, UI_TEXT.alreadyHandled)];
  const event = answerEvent(ctx, botName, update, classified, row, {
    kind: "button",
    option: { index: press.index, label: option.label, value: option.value, terminal },
    closed: terminal,
    files: [],
  });
  enqueueAnswer(ctx, row, event);

  const effects = [answerCallback(ctx, botName, callback.id, option.label)];
  if (terminal) {
    const original = callback.message;
    effects.push(async () => {
      try {
        if (original?.text !== undefined) {
          // Re-send the rendered text with its entities rather than re-parsing markup, so no escaping is needed.
          const who = sender.first_name ? ` (${sender.first_name})` : "";
          await callTelegram(ctx, botName, "editMessageText", {
            ...target,
            text: `${original.text}\n\n→ ${option.label}${who}`,
            ...(original.entities ? { entities: original.entities } : {}),
            reply_markup: REMOVE_KEYBOARD,
          }, { retryFloodWait: true });
        } else {
          await removeButtons();
        }
      } catch (error) {
        ctx.log.warn("could not mark the prompt as answered", { prompt: row.id, error });
      }
    });
  }
  return effects;
}

/** Handles a reply to an open text prompt. Runs inside the ingest transaction. */
export function handlePromptReply(ctx: HubContext, botName: string, update: TgUpdate, classified: Classified, promptId: string): void {
  const row = ctx.store.getPrompt(promptId);
  if (!row || row.status !== "open") return;
  const message = classified.message!;
  const bot = ctx.bots.get(botName)!.config;
  if (row.expires_at <= ctx.now()) {
    ctx.store.closePrompt(row.id, "expired");
    return;
  }
  if (row.role && !hasRole(bot, row.role, message.from?.id)) {
    ctx.log.debug("prompt reply refused: missing role", { bot: botName, prompt: row.id, user: message.from?.id });
    ctx.metrics.updatesUnauthorized++;
    return;
  }
  const closed = row.mode === "once";
  if (closed && !ctx.store.closePrompt(row.id, "closed")) return;
  const fields: Parameters<typeof answerEvent>[5] = { kind: "text", closed, message, files: extractFiles(message) };
  const text = message.text ?? message.caption;
  if (text !== undefined) fields.text = text;
  enqueueAnswer(ctx, row, answerEvent(ctx, botName, update, classified, row, fields));
}

/** Marks expired prompts and removes their buttons; returns how many expired. */
export async function expirePrompts(ctx: HubContext): Promise<number> {
  const rows = ctx.store.expiredPrompts(ctx.now(), 50);
  for (const row of rows) {
    if (!ctx.store.closePrompt(row.id, "expired") || row.kind !== "buttons") continue;
    try {
      await callTelegram(ctx, row.bot, "editMessageReplyMarkup", { chat_id: row.chat_id, message_id: row.message_id, reply_markup: REMOVE_KEYBOARD });
    } catch (error) {
      ctx.log.debug("could not remove expired prompt buttons", { prompt: row.id, error });
    }
  }
  return rows.length;
}

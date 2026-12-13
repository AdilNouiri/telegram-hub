import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { AlertResult, BotStatus, BroadcastResult, ChatId } from "@adilnouiri/telegram-hub-sdk";
import { HUB_OWNED_METHODS, sha256Hex, type BotConfig, type HubConfig } from "./config.ts";
import { callTelegram, isSendingMethod, MAX_CAPTION_LENGTH, queueAlert, type AlertImage, type HubContext } from "./context.ts";
import { botThread, requireGroupChat } from "./groups.ts";
import { HttpError } from "./http.ts";
import { recordSentMessages } from "./queue.ts";
import { callbackPrefixesOf } from "./router.ts";

/** Bot API methods apps may call through `/v1/bots/<bot>/<method>`; `options.extraMethods` extends the list. */
export const DEFAULT_METHODS = [
  "sendMessage",
  "editMessageText",
  "editMessageCaption",
  "editMessageReplyMarkup",
  "editMessageMedia",
  "answerCallbackQuery",
  "sendPhoto",
  "sendDocument",
  "sendVideo",
  "sendAudio",
  "sendVoice",
  "sendAnimation",
  "sendMediaGroup",
  "sendLocation",
  "sendChatAction",
  "copyMessage",
  "forwardMessage",
  "deleteMessage",
  "pinChatMessage",
  "unpinChatMessage",
  "getChat",
];

// sendMessage text: "1-4096 characters after entities parsing" (https://core.telegram.org/bots/api#sendmessage).
export const MAX_TEXT_LENGTH = 4096;
const MAX_CALLBACK_DATA_BYTES = 64;
const MAX_BROADCAST_CHATS = 10_000;
const MAX_ALERT_TEXT_LENGTH = 3500;
const ALERT_KEY_PATTERN = /^[A-Za-z0-9:._-]{1,64}$/;
const MAX_IMAGE_URL_LENGTH = 2048;
// "The photo must be at most 10 MB in size" (https://core.telegram.org/bots/api#sendphoto).
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

/** Returns the canonical spelling of an allowed method (Bot API method names are case-insensitive), or undefined. */
export function allowedMethod(config: HubConfig, name: string): string | undefined {
  const lower = name.toLowerCase();
  if (HUB_OWNED_METHODS.has(lower)) return undefined;
  return [...DEFAULT_METHODS, ...config.options.extraMethods].find((method) => method.toLowerCase() === lower);
}

/**
 * Turns a chat id given as a decimal string, as apps read it from an environment variable, into
 * the number the access lists hold. Anything else, such as an @username, is returned unchanged.
 */
export function numericChatId(chatId: unknown): unknown {
  if (typeof chatId !== "string" || !/^-?\d+$/.test(chatId)) return chatId;
  const number = Number(chatId);
  return Number.isSafeInteger(number) ? number : chatId;
}

/** Rejects a chat outside the bot's `access` lists, when the bot has any. */
export function checkOutboundChat(bot: BotConfig, chatId: unknown): void {
  const access = bot.access;
  if (!access || (!access.chats && !access.users && !access.roles)) return;
  const allowed = new Set<number>([...(access.chats ?? []), ...(access.users ?? [])]);
  for (const role of access.roles ?? []) for (const user of bot.roles[role] ?? []) allowed.add(user);
  if (typeof chatId !== "number" || !allowed.has(chatId)) throw new HttpError(403, `chat ${String(chatId)} is not in the access list of bot ${bot.name}`);
}

/** Refuses a missing, empty or whitespace-only text: Telegram would reject it, or worse, send a useless message. */
export function requireText(value: unknown, field: string): void {
  if (typeof value !== "string" || value.trim() === "") throw new HttpError(400, `${field} must be a non-empty string (empty or whitespace-only text is refused)`);
}

function parseMaybeJson(value: unknown, field: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new HttpError(400, `${field} is not valid JSON`);
  }
}

function checkCallbackData(bot: BotConfig, app: string, replyMarkup: unknown): void {
  const keyboard = (parseMaybeJson(replyMarkup, "reply_markup") as { inline_keyboard?: unknown } | undefined)?.inline_keyboard;
  if (!Array.isArray(keyboard)) return;
  const prefixes = callbackPrefixesOf(bot, app);
  for (const row of keyboard) {
    if (!Array.isArray(row)) continue;
    for (const button of row as { callback_data?: unknown }[]) {
      if (button?.callback_data === undefined) continue;
      const data = button.callback_data;
      if (typeof data !== "string" || data === "") throw new HttpError(400, "callback_data must be a non-empty string");
      if (Buffer.byteLength(data) > MAX_CALLBACK_DATA_BYTES) throw new HttpError(400, `callback_data "${data}" exceeds ${MAX_CALLBACK_DATA_BYTES} bytes`);
      const prefix = data.split(":", 1)[0]!;
      if (!prefixes.has(prefix)) {
        throw new HttpError(400, `callback_data "${data}" must start with a callback prefix routed to app "${app}" on bot ${bot.name} (have: ${[...prefixes].join(", ") || "none"})`);
      }
    }
  }
}

/**
 * Checks an app's Bot API call before it reaches Telegram. `chat_id`, `from_chat_id` (the chat that
 * forwardMessage and copyMessage read from) and `reply_parameters.chat_id` (the chat of a quoted
 * message) must pass the bot's access lists; a decimal string `chat_id` or `from_chat_id` becomes a number first.
 */
export function validateParams(bot: BotConfig, app: string, method: string, params: Record<string, unknown>): void {
  if (params.chat_id !== undefined) {
    params.chat_id = numericChatId(params.chat_id);
    checkOutboundChat(bot, params.chat_id);
  }
  if (params.from_chat_id !== undefined) {
    params.from_chat_id = numericChatId(params.from_chat_id);
    checkOutboundChat(bot, params.from_chat_id);
  }
  if (params.reply_parameters !== undefined) {
    const quoted = (parseMaybeJson(params.reply_parameters, "reply_parameters") as { chat_id?: unknown } | null)?.chat_id;
    if (quoted !== undefined) checkOutboundChat(bot, numericChatId(quoted));
  }
  if (method === "sendMessage" || method === "editMessageText") requireText(params.text, "text");
  if (params.caption !== undefined) requireText(params.caption, "caption");
  if (Array.isArray(params.media)) {
    for (const item of params.media as { caption?: unknown }[]) if (item?.caption !== undefined) requireText(item.caption, "media caption");
  }
  if (params.reply_markup !== undefined) checkCallbackData(bot, app, params.reply_markup);
}

/** Splits plain text into chunks of at most `limit` UTF-16 units, preferring line breaks, then spaces. */
export function splitText(text: string, limit = MAX_TEXT_LENGTH): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) {
      cut = limit;
      // Do not cut a surrogate pair in half.
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, "");
  }
  if (rest.trim() !== "") parts.push(rest);
  return parts;
}

/** Plain text longer than the limit is split; formatted text is left to Telegram, whose limit counts parsed text. */
function needsSplit(method: string, params: Record<string, unknown>): boolean {
  return method === "sendMessage" && params.parse_mode === undefined && params.entities === undefined && typeof params.text === "string" && params.text.length > MAX_TEXT_LENGTH;
}

/** Turns one sendMessage into several, keeping the reply on the first part and the keyboard on the last. */
function splitMessage(params: Record<string, unknown>): Record<string, unknown>[] {
  const chunks = splitText(params.text as string);
  return chunks.map((text, index) => {
    const part: Record<string, unknown> = { ...params, text };
    if (index > 0) delete part.reply_parameters;
    if (index < chunks.length - 1) delete part.reply_markup;
    return part;
  });
}

/** Puts a message without a topic into the bot's topic, when it goes to a group that gives the bot one. */
function withBotThread(ctx: HubContext, botName: string, method: string, params: Record<string, unknown>): Record<string, unknown> {
  if (!isSendingMethod(method) || params.message_thread_id !== undefined) return params;
  const thread = botThread(ctx, botName, params.chat_id);
  return thread === undefined ? params : { ...params, message_thread_id: thread };
}

/** Replaces a `group` key by the group's chat as `chat_id`; Telegram itself knows no `group` parameter. */
function withGroupChat(ctx: HubContext, params: Record<string, unknown>): Record<string, unknown> {
  if (params.group === undefined) return params;
  if (params.chat_id !== undefined) throw new HttpError(400, "give either chat_id or group, not both");
  const { group, ...rest } = params;
  return { ...rest, chat_id: requireGroupChat(ctx, group) };
}

export async function callMethod(ctx: HubContext, app: string, botName: string, methodName: string, body: Record<string, unknown>) {
  const method = allowedMethod(ctx.config, methodName);
  if (!method) throw new HttpError(403, `method ${methodName} is not allowed through the hub`);
  const bot = ctx.bots.get(botName)!.config;
  const checked = withGroupChat(ctx, body);
  validateParams(bot, app, method, checked);
  const params = withBotThread(ctx, botName, method, checked);
  const calls = needsSplit(method, params) ? splitMessage(params) : [params];
  const results: unknown[] = [];
  for (const call of calls) {
    const result = await callTelegram(ctx, botName, method, call, { retryFloodWait: true });
    if (isSendingMethod(method)) recordSentMessages(ctx, botName, app, result);
    results.push(result);
  }
  return calls.length > 1 ? { result: results.at(-1), parts: results } : { result: results[0] };
}

export function broadcast(ctx: HubContext, app: string, botName: string, body: Record<string, unknown>): BroadcastResult {
  const method = allowedMethod(ctx.config, typeof body.method === "string" ? body.method : "sendMessage");
  if (!method || !isSendingMethod(method)) throw new HttpError(400, "method must be an allowed sending method (sendMessage, sendPhoto, ...)");
  const chatIds = body.chatIds;
  if (!Array.isArray(chatIds) || chatIds.length === 0 || chatIds.length > MAX_BROADCAST_CHATS) {
    throw new HttpError(400, `chatIds must be a list of 1 to ${MAX_BROADCAST_CHATS} chat ids`);
  }
  if (typeof body.params !== "object" || body.params === null || Array.isArray(body.params)) throw new HttpError(400, "params must be an object");
  const bot = ctx.bots.get(botName)!.config;
  const base = body.params as Record<string, unknown>;
  const perChat = chatIds.map((chatId: unknown) => {
    if (typeof chatId !== "number" && typeof chatId !== "string") throw new HttpError(400, "each chat id must be a number or an @username");
    const checked = { ...base, chat_id: chatId };
    validateParams(bot, app, method, checked);
    const params = withBotThread(ctx, botName, method, checked);
    return { chatId, calls: needsSplit(method, params) ? splitMessage(params) : [params] };
  });
  const broadcastId = randomBytes(9).toString("base64url");
  const now = ctx.now();
  ctx.store.transaction(() => {
    for (const { chatId, calls } of perChat) {
      for (const params of calls) {
        ctx.store.enqueue({ kind: "send", app, bot: botName, orderKey: `${botName}:${chatId}`, groupId: broadcastId, payload: { method, params }, now });
      }
    }
  });
  ctx.kickQueue();
  return broadcastStatus(ctx, app, broadcastId);
}

export function broadcastStatus(ctx: HubContext, app: string, broadcastId: string): BroadcastResult {
  const jobs = ctx.store.jobsInGroup(broadcastId, app);
  if (jobs.length === 0) throw new HttpError(404, "broadcast not found");
  const byChat = new Map<string, { chatId: ChatId; status: "pending" | "sent" | "failed"; messageId?: number; error?: string }>();
  for (const job of jobs) {
    const chatId = (JSON.parse(job.payload) as { params: { chat_id: ChatId } }).params.chat_id;
    const entry = byChat.get(String(chatId)) ?? { chatId, status: "sent" as const };
    if (job.status === "pending") entry.status = entry.status === "failed" ? "failed" : "pending";
    else if (job.status === "failed" || job.status === "dead") {
      entry.status = "failed";
      if (job.last_error) entry.error = job.last_error;
    } else if (job.result) {
      const messageId = (JSON.parse(job.result) as { messageId?: number }).messageId;
      if (messageId !== undefined) entry.messageId = messageId;
    }
    byChat.set(String(chatId), entry);
  }
  const results = [...byChat.values()];
  return {
    broadcastId,
    total: results.length,
    pending: results.filter((r) => r.status === "pending").length,
    sent: results.filter((r) => r.status === "sent").length,
    failed: results.filter((r) => r.status === "failed").length,
    results,
  };
}

/** A bot's state for an app that may use it. Only the host of the webhook URL is given: its path or query could hold a secret. */
export async function botStatus(ctx: HubContext, app: string, botName: string): Promise<BotStatus> {
  const transport = ctx.bots.get(botName)!.config.transport;
  let webhook: BotStatus["webhook"];
  if (transport === "webhook") {
    // getWebhookInfo: https://core.telegram.org/bots/api#getwebhookinfo
    const info = await callTelegram<{ url: string; pending_update_count: number; last_error_date?: number; last_error_message?: string }>(ctx, botName, "getWebhookInfo", {});
    webhook = { host: URL.parse(info.url)?.host || null, pendingUpdateCount: info.pending_update_count };
    if (info.last_error_date !== undefined) webhook.lastErrorDate = new Date(info.last_error_date * 1000).toISOString();
    if (info.last_error_message !== undefined) webhook.lastErrorMessage = info.last_error_message;
  }
  const lastUpdateAt = ctx.store.lastUpdateAt(botName);
  const lastDeliveryAt = ctx.store.lastDeliveryAt(app, botName);
  return {
    bot: botName,
    transport,
    ...(webhook ? { webhook } : {}),
    lastUpdateAt: lastUpdateAt === undefined ? null : new Date(lastUpdateAt).toISOString(),
    lastDeliveryAt: lastDeliveryAt === undefined ? null : new Date(lastDeliveryAt).toISOString(),
  };
}

/**
 * Posts an app's alert to the hub's alert chat as "[<app>] <text>". The throttle key carries the
 * app's name, so an app can collapse neither another app's alerts nor the hub's own.
 */
export async function appAlert(ctx: HubContext, app: string, body: Record<string, unknown>): Promise<AlertResult> {
  requireText(body.text, "text");
  const text = (body.text as string).trim();
  if (text.length > MAX_ALERT_TEXT_LENGTH) throw new HttpError(400, `text must be at most ${MAX_ALERT_TEXT_LENGTH} characters`);
  const image = await alertImage(body.image);
  const message = `[${app}] ${text}`;
  if (image !== undefined && message.length > MAX_CAPTION_LENGTH) {
    throw new HttpError(400, `with an image, text must be at most ${MAX_CAPTION_LENGTH - `[${app}] `.length} characters: Telegram's caption limit, with the "[${app}] " prefix`);
  }
  const imageId = image === undefined ? "" : typeof image === "string" ? image : sha256Hex(image.data);
  const key = body.key === undefined ? sha256Hex(image === undefined ? text : `${text}\n${imageId}`) : body.key;
  if (typeof key !== "string" || !ALERT_KEY_PATTERN.test(key)) throw new HttpError(400, `key must match ${ALERT_KEY_PATTERN}`);
  if (!ctx.config.alerts) throw new HttpError(503, "the hub has no alert chat: `alerts` is not set in its configuration");
  const throttleKey = `app:${app}:${key}`;
  const sent = queueAlert(ctx, throttleKey, message, image);
  ctx.log.warn("alert", { alert: throttleKey, app, sent, ...(image === undefined ? {} : { image: typeof image === "string" ? "url" : "file" }) });
  return { sent };
}

/** An alert's optional image: an http(s) URL in JSON, or a file in a multipart form. */
async function alertImage(value: unknown): Promise<AlertImage | undefined> {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    let url: URL | undefined;
    try {
      url = new URL(value);
    } catch {
      url = undefined;
    }
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || value.length > MAX_IMAGE_URL_LENGTH) {
      throw new HttpError(400, `image must be an http(s) URL of at most ${MAX_IMAGE_URL_LENGTH} characters, or a file sent as multipart/form-data`);
    }
    return value;
  }
  if (value instanceof File) {
    if (value.size === 0) throw new HttpError(400, "image is an empty file");
    if (value.size > MAX_PHOTO_BYTES) throw new HttpError(413, `image must be at most ${MAX_PHOTO_BYTES} bytes, Telegram's limit for a photo`);
    return { data: Buffer.from(await value.arrayBuffer()), filename: value.name || "image", type: value.type || "application/octet-stream" };
  }
  throw new HttpError(400, "image must be an http(s) URL, or a file sent as multipart/form-data");
}

/** Streams a file received by the bot to the app; the bot token never leaves the hub. */
export async function downloadFile(ctx: HubContext, botName: string, fileId: string, res: ServerResponse): Promise<void> {
  const limit = ctx.config.options.maxDownloadBytes;
  const file = await callTelegram<{ file_path?: string; file_size?: number }>(ctx, botName, "getFile", { file_id: fileId }, { retryFloodWait: true });
  if (file.file_size !== undefined && file.file_size > limit) throw new HttpError(413, `file is larger than the ${limit}-byte download limit`);
  if (!file.file_path) throw new HttpError(404, "file is not available for download");
  const response = await ctx.bots.get(botName)!.client.fetchFile(file.file_path);
  if (!response.ok || !response.body) throw new HttpError(502, `file download failed (HTTP ${response.status})`);
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  const length = response.headers.get("content-length");
  if (length) {
    if (Number(length) > limit) {
      await response.body.cancel();
      throw new HttpError(413, `file is larger than the ${limit}-byte download limit`);
    }
    headers["content-length"] = length;
  }
  res.writeHead(200, headers);
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) {
      res.destroy(new Error("download limit exceeded"));
      return;
    }
    res.write(chunk);
  }
  res.end();
}

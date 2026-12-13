import { setTimeout as sleep } from "node:timers/promises";
import type { BotConfig, HubConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import type { RateLimiter } from "./rate-limit.ts";
import type { Store } from "./store.ts";
import { TelegramError, type TelegramClient } from "./telegram.ts";

export interface BotRuntime {
  config: BotConfig;
  client: TelegramClient;
  /** Username from getMe, used to recognise "/command@thisbot" in groups. */
  username?: string;
  /** Name from getMe (`first_name`), given to the forum topics the hub creates for the bot. */
  firstName?: string;
  lastUpdateAt?: number;
  lastError?: { at: number; message: string };
  /** Start of the current run of failed getUpdates or getWebhookInfo calls; unset once one succeeds. */
  apiFailingSince?: number;
  /** Last webhook error date reported by getWebhookInfo that was already alerted. */
  lastWebhookErrorDate?: number;
}

export interface Metrics {
  updatesReceived: number;
  updatesDuplicate: number;
  updatesUnauthorized: number;
  updatesUnrouted: number;
  eventsQueued: number;
  deliveriesSucceeded: number;
  deliveriesFailed: number;
  sendsSucceeded: number;
  sendsFailed: number;
  telegramFloodWaits: number;
  alertsSent: number;
}

export function emptyMetrics(): Metrics {
  return {
    updatesReceived: 0,
    updatesDuplicate: 0,
    updatesUnauthorized: 0,
    updatesUnrouted: 0,
    eventsQueued: 0,
    deliveriesSucceeded: 0,
    deliveriesFailed: 0,
    sendsSucceeded: 0,
    sendsFailed: 0,
    telegramFloodWaits: 0,
    alertsSent: 0,
  };
}

/** The rate limiter would make the call wait longer than allowed. */
export class RateLimitedError extends Error {
  override readonly name = "RateLimitedError";
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(`rate limited, retry after ${retryAfterSeconds}s`);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** App name used for jobs the hub creates itself (alerts). */
export const HUB_APP = "_hub";
const ALERT_THROTTLE_MS = 10 * 60_000;

export interface HubContext {
  config: HubConfig;
  store: Store;
  log: Logger;
  limiter: RateLimiter;
  bots: Map<string, BotRuntime>;
  metrics: Metrics;
  now: () => number;
  fetch: typeof fetch;
  /** Wakes the queue worker after new jobs were committed. */
  kickQueue: () => void;
  /** Telegram calls still running after their webhook request was answered; awaited on shutdown. */
  background: Set<Promise<void>>;
}

const SENDING_METHOD = /^(send|copymessage|forwardmessage)/i;

/** Methods that post a new message, which Telegram's per-chat limits apply to. */
export function isSendingMethod(method: string): boolean {
  return SENDING_METHOD.test(method);
}

/**
 * Calls the Bot API for `bot` through the rate limiter. A 429 is applied to the limiter and,
 * when `retryFloodWait` is set and the wait fits in `maxWaitMs`, retried once.
 */
export async function callTelegram<T>(
  ctx: HubContext,
  botName: string,
  method: string,
  params: Record<string, unknown>,
  options: { maxWaitMs?: number; retryFloodWait?: boolean } = {},
): Promise<T> {
  const bot = ctx.bots.get(botName);
  if (!bot) throw new Error(`unknown bot ${botName}`);
  const chatId = params.chat_id as number | string | undefined;
  const sending = isSendingMethod(method);
  const maxWaitMs = options.maxWaitMs ?? ctx.config.options.rateLimits.maxWaitMs;
  for (let attempt = 0; ; attempt++) {
    if (sending && chatId !== undefined) {
      const wait = ctx.limiter.reserveChat(botName, chatId, maxWaitMs);
      if (wait === undefined) throw new RateLimitedError(Math.max(1, Math.ceil(ctx.limiter.chatDelay(botName, chatId) / 1000)));
      if (wait > 0) await sleep(wait);
    }
    const globalWait = ctx.limiter.reserveGlobal(botName);
    if (globalWait > 0) await sleep(globalWait);
    try {
      return await bot.client.call<T>(method, params);
    } catch (error) {
      if (error instanceof TelegramError && error.errorCode === 429) {
        ctx.metrics.telegramFloodWaits++;
        const retryAfter = error.retryAfter ?? 1;
        ctx.limiter.penalize(botName, chatId, retryAfter);
        if (options.retryFloodWait && attempt === 0 && retryAfter * 1000 <= maxWaitMs) continue;
      } else {
        bot.lastError = { at: ctx.now(), message: (error as Error).message };
      }
      throw error;
    }
  }
}

const lastAlertAt = new WeakMap<HubContext, Map<string, number>>();

/** An image for an alert: an http(s) URL Telegram downloads, or a file the hub uploads. */
export type AlertImage = string | { data: Buffer; filename: string; type: string };

// A photo's caption: "0-1024 characters after entities parsing" (https://core.telegram.org/bots/api#sendphoto).
export const MAX_CAPTION_LENGTH = 1024;

/**
 * The payload of a send job. `upload` is a file kept in the job (base64), so that a retry after a
 * restart still has it; `fallback` is sent instead when Telegram refuses the call for good.
 */
export interface SendJobPayload {
  method: string;
  params: Record<string, unknown>;
  /** `data` is emptied once the file is sent, and `bytes` then keeps its size. */
  upload?: { field: string; data: string; filename: string; type: string; bytes?: number };
  fallback?: { method: string; params: Record<string, unknown> };
}

/**
 * Queues `text` for the configured alert chat as a job of the hub itself, at most once per `key`
 * every 10 minutes. With an image, the text is its caption and the job keeps the text alone as a
 * fallback for an image Telegram refuses. Returns whether the message was queued.
 */
export function queueAlert(ctx: HubContext, key: string, text: string, image?: AlertImage): boolean {
  const target = ctx.config.alerts;
  if (!target) return false;
  let seen = lastAlertAt.get(ctx);
  if (!seen) lastAlertAt.set(ctx, (seen = new Map()));
  const now = ctx.now();
  if ((seen.get(key) ?? -Infinity) > now - ALERT_THROTTLE_MS) return false;
  // Apps choose the keys, so forget the expired ones rather than keep every key ever seen.
  for (const [seenKey, at] of seen) if (at <= now - ALERT_THROTTLE_MS) seen.delete(seenKey);
  seen.set(key, now);
  const params: Record<string, unknown> = { chat_id: target.chatId, text: text.slice(0, 4096) };
  if (target.threadId !== undefined) params.message_thread_id = target.threadId;
  let payload: SendJobPayload = { method: "sendMessage", params };
  if (image !== undefined) {
    const { text: caption, ...photoParams } = params;
    payload = {
      method: "sendPhoto",
      params: { ...photoParams, caption: (caption as string).slice(0, MAX_CAPTION_LENGTH), ...(typeof image === "string" ? { photo: image } : {}) },
      ...(typeof image === "string" ? {} : { upload: { field: "photo", data: image.data.toString("base64"), filename: image.filename, type: image.type } }),
      fallback: { method: "sendMessage", params },
    };
  }
  ctx.store.enqueue({ kind: "send", app: HUB_APP, bot: target.bot, orderKey: `${target.bot}:${target.chatId}`, payload, now });
  ctx.metrics.alertsSent++;
  ctx.kickQueue();
  return true;
}

/** Reports a hub failure to the configured alert chat, at most once per `key` every 10 minutes. */
export function raiseAlert(ctx: HubContext, key: string, text: string): void {
  ctx.log.warn("alert", { alert: key, detail: text });
  queueAlert(ctx, key, `[telegram-hub] ${text}`);
}

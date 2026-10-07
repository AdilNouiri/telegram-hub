import type { RateLimitOptions } from "./config.ts";

/**
 * Spaces outgoing Bot API calls per bot so they stay inside the documented limits
 * (https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this):
 * one message per second per chat, 20 per minute per group, about 30 per second overall.
 *
 * A call first reserves its chat slot (`reserveChat`), sleeps until then, and only then
 * takes a global slot (`reserveGlobal`). Booking the global slot late keeps a busy chat
 * from pushing every other chat back. Slots are handed out in call order, so the calls
 * for one chat leave in the order they were made.
 */
export class RateLimiter {
  private readonly nextAt = new Map<string, number>();
  private readonly options: RateLimitOptions;
  private readonly now: () => number;

  constructor(options: RateLimitOptions, now: () => number = Date.now) {
    this.options = options;
    this.now = now;
  }

  private chatKeys(bot: string, chatId: number | string): [string, number][] {
    const keys: [string, number][] = [[`${bot}:${chatId}`, 1000 / this.options.perChatPerSecond]];
    if (isGroupChat(chatId)) keys.push([`${bot}:${chatId}:group`, 60_000 / this.options.perGroupPerMinute]);
    return keys;
  }

  private book(keys: [string, number][], maxWaitMs: number): number | undefined {
    const now = this.now();
    let startAt = now;
    for (const [key] of keys) startAt = Math.max(startAt, this.nextAt.get(key) ?? 0);
    const wait = startAt - now;
    if (wait > maxWaitMs) return undefined;
    for (const [key, interval] of keys) this.nextAt.set(key, startAt + interval);
    if (this.nextAt.size > 10_000) this.prune(now);
    return Math.ceil(wait);
  }

  /**
   * Reserves the chat slot of a message-sending call and returns the milliseconds to wait,
   * or `undefined` (reserving nothing) when that wait would exceed `maxWaitMs`.
   */
  reserveChat(bot: string, chatId: number | string, maxWaitMs = this.options.maxWaitMs): number | undefined {
    return this.book(this.chatKeys(bot, chatId), maxWaitMs);
  }

  /** Reserves the bot-wide slot every call needs and returns the milliseconds to wait. */
  reserveGlobal(bot: string): number {
    return this.book([[bot, 1000 / this.options.globalPerSecond]], Infinity)!;
  }

  /** Milliseconds until a message could be sent to this chat. */
  chatDelay(bot: string, chatId: number | string): number {
    const now = this.now();
    let startAt = now;
    for (const [key] of this.chatKeys(bot, chatId)) startAt = Math.max(startAt, this.nextAt.get(key) ?? 0);
    return startAt - now;
  }

  /** Applies a 429 `retry_after` from Telegram to the chat (or the whole bot when no chat is known). */
  penalize(bot: string, chatId: number | string | undefined, retryAfterSeconds: number): void {
    const key = chatId === undefined ? bot : `${bot}:${chatId}`;
    const until = this.now() + retryAfterSeconds * 1000;
    this.nextAt.set(key, Math.max(this.nextAt.get(key) ?? 0, until));
  }

  private prune(now: number): void {
    for (const [key, at] of this.nextAt) if (at < now) this.nextAt.delete(key);
  }
}

/** Private chats have positive ids; groups, supergroups and channels have negative ids or an @username. */
export function isGroupChat(chatId: number | string): boolean {
  if (typeof chatId === "number") return chatId < 0;
  return chatId.startsWith("@") || chatId.startsWith("-");
}

import type { TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import type { Access, BotConfig, Route } from "./config.ts";
import { RESERVED_CALLBACK_PREFIX } from "./config.ts";
import type { Classified } from "./events.ts";
import { classify } from "./events.ts";

export interface RouteLookups {
  /** Open or closed text prompt whose message is `messageId`, if any. */
  textPromptFor(chatId: number, messageId: number): string | undefined;
  /** App that sent `messageId` through the hub, if still known and allowed on this bot. */
  senderOf(chatId: number, messageId: number): string | undefined;
  /** Chat of a declared group, while it is known. */
  groupChat(group: string): number | undefined;
  /** Forum topic a declared group gives this bot, when `chatId` is that group's chat. */
  botThread(chatId: number): number | undefined;
}

export type Decision =
  | { action: "prompt-press"; classified: Classified; promptId: string; version: number; index: number }
  | { action: "prompt-reply"; classified: Classified; promptId: string }
  /** `replyTo`: the update replies to `messageId`, which `app` sent through the hub; only that app's event says so. */
  | { action: "deliver"; classified: Classified; apps: string[]; replyTo?: { app: string; messageId: number } }
  | { action: "drop"; classified?: Classified; reason: "unsupported" | "unauthorized" | "other-thread" | "unrouted" };

/** Callback data of hub prompt buttons: "h:<promptId>:<version>:<optionIndex>". */
export function promptCallbackData(promptId: string, version: number, index: number): string {
  return `${RESERVED_CALLBACK_PREFIX}:${promptId}:${version}:${index}`;
}

function parsePromptCallback(data: string): { promptId: string; version: number; index: number } | undefined {
  const match = /^h:([A-Za-z0-9_-]{1,32}):(\d{1,6}):(\d{1,3})$/.exec(data);
  if (!match) return undefined;
  return { promptId: match[1]!, version: Number(match[2]), index: Number(match[3]) };
}

export function hasRole(bot: BotConfig, role: string, userId: number | undefined): boolean {
  return userId !== undefined && (bot.roles[role]?.includes(userId) ?? false);
}

/**
 * True when the update's chat and user satisfy `access`. `chats` restricts the chat;
 * `users` and `roles` together restrict the user: being listed in either is enough.
 */
export function isAllowed(bot: BotConfig, access: Access | undefined, chatId: number | undefined, userId: number | undefined): boolean {
  if (!access) return true;
  if (access.chats && (chatId === undefined || !access.chats.includes(chatId))) return false;
  if (access.users || access.roles) {
    if (userId === undefined) return false;
    const listed = access.users?.includes(userId) ?? false;
    const inRole = (access.roles ?? []).some((role) => hasRole(bot, role, userId));
    if (!listed && !inRole) return false;
  }
  return true;
}

export function routeMatches(route: Route, classified: Classified, callbackData: string | undefined, lookups: RouteLookups): boolean {
  if (route.updates && !route.updates.includes(classified.kind)) return false;
  if (route.commands && !(classified.command && route.commands.includes(classified.command.command))) return false;
  if (route.startPayload !== undefined) {
    if (classified.command?.command !== "start" || !classified.command.args.startsWith(route.startPayload)) return false;
  }
  if (route.callbackPrefix !== undefined) {
    if (classified.kind !== "callback_query" || callbackData === undefined) return false;
    if (callbackData !== route.callbackPrefix && !callbackData.startsWith(`${route.callbackPrefix}:`)) return false;
  }
  if (route.chats && (classified.chat === undefined || !route.chats.includes(classified.chat.id))) return false;
  const chatId = classified.chat?.id;
  if (route.groups && (chatId === undefined || !route.groups.some((group) => lookups.groupChat(group) === chatId))) return false;
  if (route.threads && (classified.threadId === undefined || !route.threads.includes(classified.threadId))) return false;
  return true;
}

/**
 * Decides where an update goes. Precedence, first match wins:
 *   1. bot-level `access` (failing it drops the update);
 *   2. hub prompt buttons (callback data "h:...") and replies to a text prompt;
 *   3. a non-command reply to a message an app sent through the hub goes back to that app;
 *   4. the bot's `routes`, in configuration order; a matching route whose `access` fails drops the update.
 *      A command replying to a message an app sent still carries `replyTo`, for that app's event.
 *      In a group that gives the bot a forum topic, a message posted outside that topic is dropped first;
 *   5. nothing matched: dropped.
 */
export function route(bot: BotConfig, update: TgUpdate, lookups: RouteLookups, botUsername?: string): Decision {
  const classified = classify(update, botUsername);
  if (!classified) return { action: "drop", reason: "unsupported" };
  const chatId = classified.chat?.id;
  const userId = classified.from?.id;
  if (!isAllowed(bot, bot.access, chatId, userId)) return { action: "drop", classified, reason: "unauthorized" };

  const callbackData = update.callback_query?.data;
  if (callbackData?.startsWith(`${RESERVED_CALLBACK_PREFIX}:`)) {
    const parsed = parsePromptCallback(callbackData);
    if (!parsed) return { action: "drop", classified, reason: "unrouted" };
    return { action: "prompt-press", classified, ...parsed };
  }

  const repliedTo = classified.kind === "message" ? classified.message?.reply_to_message : undefined;
  let replyTo: { app: string; messageId: number } | undefined;
  if (repliedTo && chatId !== undefined) {
    const promptId = lookups.textPromptFor(chatId, repliedTo.message_id);
    if (promptId) return { action: "prompt-reply", classified, promptId };
    const app = lookups.senderOf(chatId, repliedTo.message_id);
    if (app) {
      replyTo = { app, messageId: repliedTo.message_id };
      if (!classified.command) return { action: "deliver", classified, apps: [app], replyTo };
    }
  }

  if ((classified.kind === "message" || classified.kind === "edited_message") && chatId !== undefined) {
    const thread = lookups.botThread(chatId);
    if (thread !== undefined && classified.threadId !== thread) return { action: "drop", classified, reason: "other-thread" };
  }
  for (const candidate of bot.routes) {
    if (!routeMatches(candidate, classified, callbackData, lookups)) continue;
    if (!isAllowed(bot, candidate.access, chatId, userId)) return { action: "drop", classified, reason: "unauthorized" };
    return { action: "deliver", classified, apps: candidate.apps, ...(replyTo ? { replyTo } : {}) };
  }
  return { action: "drop", classified, reason: "unrouted" };
}

/** Callback prefixes an app may put in the callback_data of the buttons it sends on `bot`. */
export function callbackPrefixesOf(bot: BotConfig, app: string): Set<string> {
  const prefixes = new Set<string>();
  for (const candidate of bot.routes) if (candidate.callbackPrefix && candidate.apps.includes(app)) prefixes.add(candidate.callbackPrefix);
  return prefixes;
}

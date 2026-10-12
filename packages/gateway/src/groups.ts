import { randomBytes } from "node:crypto";
import type { TgChatMember, TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { callTelegram, type HubContext } from "./context.ts";
import { parseCommand } from "./events.ts";
import { HttpError } from "./http.ts";
import type { BotChatRow } from "./store.ts";

/** Values of the `admin` parameter of a startgroup link: https://core.telegram.org/api/links#bot-links */
export const STARTGROUP_ADMIN_RIGHTS = [
  "change_info",
  "post_messages",
  "edit_messages",
  "delete_messages",
  "restrict_members",
  "invite_users",
  "pin_messages",
  "manage_topics",
  "promote_members",
  "manage_video_chats",
  "anonymous",
  "manage_chat",
  "post_stories",
  "edit_stories",
  "delete_stories",
  "manage_direct_messages",
  "manage_tags",
];

// A startgroup parameter is at most 64 characters of [A-Za-z0-9_-]: https://core.telegram.org/bots/features#deep-linking
const LINK_TOKEN_PREFIX = "hg_";
const LINK_TTL_MS = 24 * 3600_000;

/** The rights an administrator holds: the ChatMemberAdministrator fields set to true (https://core.telegram.org/bots/api#chatmemberadministrator). */
function adminRights(member: TgChatMember): string[] | null {
  if (member.status !== "administrator") return null;
  // can_be_edited says whether the bot may edit this member's rights; it is not a right of the member.
  return Object.keys(member).filter((field) => (field === "is_anonymous" || (field.startsWith("can_") && field !== "can_be_edited")) && member[field] === true);
}

/**
 * Records the bot's own membership changes (my_chat_member) in groups, supergroups and channels.
 * Runs in the ingest transaction, before the access checks: a group that is being set up is in no access list yet.
 */
export function trackMembership(ctx: HubContext, botName: string, update: TgUpdate): void {
  const change = update.my_chat_member;
  if (!change || change.chat.type === "private") return;
  const rights = adminRights(change.new_chat_member);
  ctx.store.recordBotChat({
    bot: botName,
    chat_id: change.chat.id,
    type: change.chat.type,
    title: change.chat.title ?? null,
    status: change.new_chat_member.status,
    rights: rights === null ? null : JSON.stringify(rights),
    changed_at: change.date * 1000,
  });
}

/**
 * Links a group to the chat where the bot receives "/start@bot <token>" with a token from
 * `createGroupLink`. Runs in the ingest transaction, before the access checks, like `trackMembership`.
 * Returns true when the update carried a hub link token, which no app receives.
 */
export function linkGroup(ctx: HubContext, botName: string, update: TgUpdate, botUsername: string | undefined, now: number): boolean {
  const message = update.message;
  if (!message || (message.chat.type !== "group" && message.chat.type !== "supergroup")) return false;
  const command = parseCommand(message.text, botUsername);
  if (command?.command !== "start" || !command.args.startsWith(LINK_TOKEN_PREFIX)) return false;
  const link = ctx.store.takeGroupLinkToken(command.args, botName);
  const group = link && link.expires_at > now ? ctx.config.groups.get(link.group_key) : undefined;
  if (!group) {
    ctx.log.warn("group link refused: unknown, used or expired token", { bot: botName, chat: message.chat.id });
    return true;
  }
  ctx.store.linkGroupChat(group.key, message.chat.id, now);
  ctx.store.recordBotPresent({ bot: botName, chat_id: message.chat.id, type: message.chat.type, title: message.chat.title ?? null, changed_at: message.date * 1000 });
  ctx.log.info("group linked", { bot: botName, group: group.key, chat: message.chat.id });
  if (group.chatId !== undefined && group.chatId !== message.chat.id) {
    ctx.log.warn("group linked to another chat than its configured chatId, which stays in use", { group: group.key, chat: message.chat.id, configured: group.chatId });
  }
  return true;
}

/** The chat of a declared group: its configured `chatId`, else the chat a link attached it to. */
export function groupChatId(ctx: HubContext, key: string): number | undefined {
  const group = ctx.config.groups.get(key);
  if (!group) return undefined;
  return group.chatId ?? ctx.store.linkedGroupChat(key);
}

/** The forum topic a declared group gives `botName`, when `chatId` is that group's chat. */
export function botThread(ctx: HubContext, botName: string, chatId: unknown): number | undefined {
  if (typeof chatId !== "number") return undefined;
  for (const group of ctx.config.groups.values()) {
    const thread = group.threads?.get(botName);
    if (thread !== undefined && groupChatId(ctx, group.key) === chatId) return thread;
  }
  return undefined;
}

/** The chat of a declared group; 404 for an unknown group, 409 while its chat is not known. */
export function requireGroupChat(ctx: HubContext, key: unknown): number {
  if (typeof key !== "string" || !ctx.config.groups.has(key)) throw new HttpError(404, `unknown group ${String(key)}`);
  const chatId = groupChatId(ctx, key);
  if (chatId === undefined) {
    throw new HttpError(409, `group ${key} has no known chat yet: set its chatId in the configuration, or add a bot to it with tg-hub groups add-link`);
  }
  return chatId;
}

/**
 * Issues a single-use link that adds the bot to a group of the user's choice, optionally as an
 * administrator with `admin` rights; the "/start" Telegram then sends in that group links it to `groupKey`.
 */
export async function createGroupLink(ctx: HubContext, botName: string, groupKey: string, admin: unknown): Promise<{ url: string; expiresAt: string }> {
  if (!ctx.config.groups.has(groupKey)) throw new HttpError(404, `unknown group ${groupKey}`);
  if (admin !== undefined && (!Array.isArray(admin) || !admin.every((right) => typeof right === "string"))) {
    throw new HttpError(400, "admin must be a list of rights");
  }
  const rights = (admin ?? []) as string[];
  const unknown = rights.filter((right) => !STARTGROUP_ADMIN_RIGHTS.includes(right));
  if (unknown.length > 0) throw new HttpError(400, `unknown admin right(s) ${JSON.stringify(unknown)} (allowed: ${STARTGROUP_ADMIN_RIGHTS.join(", ")})`);
  const bot = ctx.bots.get(botName)!;
  bot.username ??= (await callTelegram<{ username?: string }>(ctx, botName, "getMe", {})).username;
  if (!bot.username) throw new HttpError(502, `getMe returned no username for bot ${botName}`);
  const token = `${LINK_TOKEN_PREFIX}${randomBytes(16).toString("base64url")}`;
  const expiresAt = ctx.now() + LINK_TTL_MS;
  ctx.store.createGroupLinkToken({ token, group: groupKey, bot: botName, expiresAt });
  const url = `https://t.me/${bot.username}?startgroup=${token}${rights.length > 0 ? `&admin=${rights.join("+")}` : ""}`;
  return { url, expiresAt: new Date(expiresAt).toISOString() };
}

/** Makes the bot leave the group's chat (leaveChat: https://core.telegram.org/bots/api#leavechat). */
export async function leaveGroup(ctx: HubContext, botName: string, groupKey: string): Promise<{ group: string; chatId: number }> {
  const chatId = requireGroupChat(ctx, groupKey);
  await callTelegram(ctx, botName, "leaveChat", { chat_id: chatId });
  ctx.store.markBotLeft(botName, chatId, ctx.now());
  return { group: groupKey, chatId };
}

function membership(row: BotChatRow) {
  return { status: row.status, rights: row.rights === null ? null : (JSON.parse(row.rights) as string[]), changedAt: new Date(row.changed_at).toISOString() };
}

/** The declared groups with the state of their bots, and every group or channel each bot is in. */
export function groupsStatus(ctx: HubContext) {
  const rows = ctx.store.botChats();
  const groupOfChat = new Map<number, string>();
  const groups = [...ctx.config.groups.values()].map((group) => {
    const linked = ctx.store.linkedGroupChat(group.key);
    const chatId = group.chatId ?? linked;
    if (chatId !== undefined) groupOfChat.set(chatId, group.key);
    const inChat = rows.filter((row) => row.chat_id === chatId);
    const names = [...new Set([...group.bots, ...inChat.map((row) => row.bot)])];
    return {
      key: group.key,
      ...(group.title === undefined ? {} : { title: group.title }),
      chatId: chatId ?? null,
      chatIdSource: group.chatId !== undefined ? "config" : linked !== undefined ? "link" : null,
      ...(group.chatId !== undefined && linked !== undefined && linked !== group.chatId ? { linkedChatId: linked } : {}),
      bots: names.map((bot) => {
        const row = inChat.find((candidate) => candidate.bot === bot);
        const thread = group.threads?.get(bot);
        return { bot, expected: group.bots.includes(bot), ...(thread === undefined ? {} : { thread }), ...(row ? membership(row) : { status: "unknown" }) };
      }),
    };
  });
  const chats: Record<string, unknown[]> = {};
  for (const row of rows) {
    const group = groupOfChat.get(row.chat_id);
    (chats[row.bot] ??= []).push({ chatId: row.chat_id, title: row.title, type: row.type, ...membership(row), ...(group === undefined ? {} : { group }) });
  }
  return { groups, chats };
}

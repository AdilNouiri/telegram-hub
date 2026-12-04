import { randomBytes } from "node:crypto";
import type { TgChat, TgChatMember, TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import type { GroupConfig } from "./config.ts";
import { callTelegram, type HubContext } from "./context.ts";
import { parseCommand } from "./events.ts";
import { HttpError } from "./http.ts";
import type { Effect } from "./prompts.ts";
import type { BotChatRow, GroupTopicRow } from "./store.ts";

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
 * Records the bot's own membership changes (my_chat_member) in groups, supergroups and channels, and starts
 * creating the bot's forum topic in each declared group it belongs to (`claimTopic`).
 * Runs in the ingest transaction, before the access checks: a group that is being set up is in no access list yet.
 * Returns the Telegram calls to make once the transaction has committed.
 */
export function trackMembership(ctx: HubContext, botName: string, update: TgUpdate, now: number): Effect[] {
  const change = update.my_chat_member;
  if (!change || change.chat.type === "private") return [];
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
  const member = { status: change.new_chat_member.status, rights };
  return [...ctx.config.groups.values()]
    .filter((group) => group.bots.includes(botName) || ctx.store.isGroupBotLinked(group.key, botName))
    .flatMap((group) => claimTopic(ctx, botName, group, change.chat, member, now));
}

/**
 * Links a group to the chat where the bot receives "/start@bot <token>" with a token from `createGroupLink`,
 * and starts creating the bot's forum topic there (`claimTopic`). Runs in the ingest transaction, before the
 * access checks, like `trackMembership`. Returns undefined when the update carries no hub link token; otherwise
 * no app receives it, and the result lists the Telegram calls to make once the transaction has committed.
 */
export function linkGroup(ctx: HubContext, botName: string, update: TgUpdate, botUsername: string | undefined, now: number): Effect[] | undefined {
  const message = update.message;
  if (!message || (message.chat.type !== "group" && message.chat.type !== "supergroup")) return undefined;
  const command = parseCommand(message.text, botUsername);
  if (command?.command !== "start" || !command.args.startsWith(LINK_TOKEN_PREFIX)) return undefined;
  const link = ctx.store.takeGroupLinkToken(command.args, botName);
  const group = link && link.expires_at > now ? ctx.config.groups.get(link.group_key) : undefined;
  if (!group) {
    ctx.log.warn("group link refused: unknown, used or expired token", { bot: botName, chat: message.chat.id });
    return [];
  }
  ctx.store.linkGroupChat(group.key, message.chat.id, now);
  ctx.store.linkGroupBot(group.key, botName, now);
  ctx.store.recordBotPresent({ bot: botName, chat_id: message.chat.id, type: message.chat.type, title: message.chat.title ?? null, changed_at: message.date * 1000 });
  ctx.log.info("group linked", { bot: botName, group: group.key, chat: message.chat.id });
  if (group.chatId !== undefined && group.chatId !== message.chat.id) {
    ctx.log.warn("group linked to another chat than its configured chatId, which stays in use", { group: group.key, chat: message.chat.id, configured: group.chatId });
  }
  // A message carries no rights: they come from the bot's last my_chat_member in this chat.
  const member = ctx.store.botChat(botName, message.chat.id)!;
  return claimTopic(ctx, botName, group, message.chat, { status: member.status, rights: member.rights === null ? null : (JSON.parse(member.rights) as string[]) }, now);
}

/**
 * Starts creating the bot's forum topic in a declared group when the bot is in the group's chat, the chat has
 * topics and the bot has no topic there yet. Runs in the ingest transaction: the claim it records keeps any later
 * update from starting a second creation. A bot without the manage_topics right gets no topic, and the reason is
 * kept for `tg-hub groups`.
 */
function claimTopic(ctx: HubContext, botName: string, group: GroupConfig, chat: TgChat, member: { status: string; rights: string[] | null }, now: number): Effect[] {
  if (chat.is_forum !== true || member.status === "left" || member.status === "kicked") return [];
  if (groupChatId(ctx, group.key) !== chat.id || groupThread(ctx, group, botName, chat.id) !== undefined) return [];
  if (!ctx.store.claimGroupTopic(group.key, botName, chat.id, now, false)) return [];
  if (!member.rights?.includes("can_manage_topics")) {
    const reason = "the bot is not an administrator with the manage_topics right";
    ctx.store.finishGroupTopic(group.key, botName, chat.id, { error: reason }, now);
    ctx.log.warn("no forum topic for the bot", { bot: botName, group: group.key, chat: chat.id, reason });
    return [];
  }
  return [
    async () => {
      try {
        await createTopic(ctx, botName, group.key, chat.id, undefined);
      } catch (error) {
        ctx.log.warn("no forum topic for the bot", { bot: botName, group: group.key, chat: chat.id, reason: (error as Error).message });
      }
    },
  ];
}

interface IconSticker {
  emoji?: string;
  custom_emoji_id?: string;
}

const iconStickers = new WeakMap<HubContext, Promise<IconSticker[]>>();

function bareEmoji(emoji: string): string {
  return emoji.replaceAll("\uFE0F", "");
}

/** The custom emoji id of the topic icon `icon`, or undefined (logged) when it cannot be found: an icon never stops a topic. */
async function topicIconId(ctx: HubContext, botName: string, icon: string): Promise<string | undefined> {
  try {
    let stickers = iconStickers.get(ctx);
    if (!stickers) {
      stickers = callTelegram<IconSticker[]>(ctx, botName, "getForumTopicIconStickers", {});
      iconStickers.set(ctx, stickers);
      stickers.catch(() => iconStickers.delete(ctx));
    }
    const wanted = bareEmoji(icon);
    const match = (await stickers).find((sticker) => sticker.emoji !== undefined && bareEmoji(sticker.emoji) === wanted);
    if (match?.custom_emoji_id) return match.custom_emoji_id;
  } catch (error) {
    ctx.log.warn("topic icon lookup failed", { bot: botName, reason: (error as Error).message });
  }
  ctx.log.warn("topic icon not found", { bot: botName, icon });
  return undefined;
}

/**
 * Creates the bot's forum topic, named after the bot unless `name` is given, and records the outcome of the
 * attempt `claimGroupTopic` started (createForumTopic: https://core.telegram.org/bots/api#createforumtopic).
 */
async function createTopic(ctx: HubContext, botName: string, groupKey: string, chatId: number, name: string | undefined): Promise<number> {
  try {
    const bot = ctx.bots.get(botName)!;
    const topicName = name ?? (bot.firstName ??= (await callTelegram<{ first_name: string }>(ctx, botName, "getMe", {})).first_name);
    const iconId = bot.config.topicIcon ? await topicIconId(ctx, botName, bot.config.topicIcon) : undefined;
    const topic = await callTelegram<{ message_thread_id: number }>(
      ctx,
      botName,
      "createForumTopic",
      { chat_id: chatId, name: topicName, ...(iconId ? { icon_custom_emoji_id: iconId } : {}) },
      { retryFloodWait: true },
    );
    ctx.store.finishGroupTopic(groupKey, botName, chatId, { thread: topic.message_thread_id }, ctx.now());
    ctx.log.info("forum topic created", { bot: botName, group: groupKey, chat: chatId, thread: topic.message_thread_id });
    return topic.message_thread_id;
  } catch (error) {
    ctx.store.finishGroupTopic(groupKey, botName, chatId, { error: (error as Error).message }, ctx.now());
    throw error;
  }
}

/** The chat of a declared group: its configured `chatId`, else the chat a link attached it to. */
export function groupChatId(ctx: HubContext, key: string): number | undefined {
  const group = ctx.config.groups.get(key);
  if (!group) return undefined;
  return group.chatId ?? ctx.store.linkedGroupChat(key);
}

/** The bot's forum topic in a declared group: its configured `threads` entry wins over the topic the hub created in `chatId`. */
function groupThread(ctx: HubContext, group: GroupConfig, botName: string, chatId: number | undefined): { thread: number; source: "config" | "stored" } | undefined {
  const configured = group.threads?.get(botName);
  if (configured !== undefined) return { thread: configured, source: "config" };
  const stored = chatId === undefined ? undefined : ctx.store.groupTopic(group.key, botName, chatId);
  return stored?.status === "created" && stored.thread_id !== null ? { thread: stored.thread_id, source: "stored" } : undefined;
}

/** The forum topic a declared group gives `botName`, when `chatId` is that group's chat. */
export function botThread(ctx: HubContext, botName: string, chatId: unknown): number | undefined {
  if (typeof chatId !== "number") return undefined;
  for (const group of ctx.config.groups.values()) {
    if (groupChatId(ctx, group.key) !== chatId) continue;
    const thread = groupThread(ctx, group, botName, chatId);
    if (thread !== undefined) return thread.thread;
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

// createForumTopic takes a name of 1-128 characters: https://core.telegram.org/bots/api#createforumtopic
const MAX_TOPIC_NAME_LENGTH = 128;

/**
 * Creates the bot's forum topic in the group's chat, for a bot that is already in the group: the automatic creation
 * only follows a link or a membership change. Also takes over a creation the hub stopped during, which only a person
 * can check. 409 when the bot already has a topic there, or while another creation is running.
 */
export async function addGroupTopic(ctx: HubContext, botName: string, groupKey: string, name: unknown): Promise<{ group: string; chatId: number; thread: number }> {
  const chatId = requireGroupChat(ctx, groupKey);
  if (name !== undefined && (typeof name !== "string" || name.length === 0 || name.length > MAX_TOPIC_NAME_LENGTH)) {
    throw new HttpError(400, `name must be a string of 1 to ${MAX_TOPIC_NAME_LENGTH} characters`);
  }
  const current = groupThread(ctx, ctx.config.groups.get(groupKey)!, botName, chatId);
  if (current) {
    throw new HttpError(409, `bot ${botName} already has topic ${current.thread} in group ${groupKey} (from the ${current.source === "config" ? "configuration" : "hub's database"})`);
  }
  if (!ctx.store.claimGroupTopic(groupKey, botName, chatId, ctx.now(), true)) throw new HttpError(409, `the topic of bot ${botName} in group ${groupKey} is being created`);
  return { group: groupKey, chatId, thread: await createTopic(ctx, botName, groupKey, chatId, name as string | undefined) };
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

/** Why a bot has no topic after the hub tried to create one. */
function topicError(row: GroupTopicRow | undefined, botName: string): string | undefined {
  if (row?.status === "failed") return row.error ?? undefined;
  if (row?.status === "interrupted") return `the hub stopped while it was creating the topic: if the group has it, put its id in threads.${botName}; otherwise run tg-hub groups add-topic`;
  return undefined;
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
        const thread = groupThread(ctx, group, bot, chatId);
        const error = thread === undefined && chatId !== undefined ? topicError(ctx.store.groupTopic(group.key, bot, chatId), bot) : undefined;
        return {
          bot,
          expected: group.bots.includes(bot),
          thread: thread?.thread ?? null,
          threadSource: thread?.source ?? null,
          ...(error === undefined ? {} : { threadError: error }),
          ...(row ? membership(row) : { status: "unknown" }),
        };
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

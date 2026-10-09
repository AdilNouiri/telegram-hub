import type { TgChatMember, TgUpdate } from "@telegram-hub/sdk";
import type { HubContext } from "./context.ts";
import type { BotChatRow } from "./store.ts";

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

/** The chat of a declared group, or undefined while it is not known. */
export function groupChatId(ctx: HubContext, key: string): number | undefined {
  return ctx.config.groups.get(key)?.chatId;
}

function membership(row: BotChatRow) {
  return { status: row.status, rights: row.rights === null ? null : (JSON.parse(row.rights) as string[]), changedAt: new Date(row.changed_at).toISOString() };
}

/** The declared groups with the state of their bots, and every group or channel each bot is in. */
export function groupsStatus(ctx: HubContext) {
  const rows = ctx.store.botChats();
  const groupOfChat = new Map<number, string>();
  const groups = [...ctx.config.groups.values()].map((group) => {
    const chatId = groupChatId(ctx, group.key);
    if (chatId !== undefined) groupOfChat.set(chatId, group.key);
    const inChat = rows.filter((row) => row.chat_id === chatId);
    const names = [...new Set([...group.bots, ...inChat.map((row) => row.bot)])];
    return {
      key: group.key,
      ...(group.title === undefined ? {} : { title: group.title }),
      chatId: chatId ?? null,
      chatIdSource: group.chatId === undefined ? null : "config",
      bots: names.map((bot) => {
        const row = inChat.find((candidate) => candidate.bot === bot);
        return { bot, expected: group.bots.includes(bot), ...(row ? membership(row) : { status: "unknown" }) };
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

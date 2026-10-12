import type {
  CallbackEvent,
  CommandEvent,
  HubFile,
  MemberEvent,
  MessageEvent,
  TgChat,
  TgMessage,
  TgUpdate,
  TgUser,
  UpdateKind,
} from "@adilnouiri/telegram-hub-sdk";

export interface Classified {
  kind: UpdateKind;
  chat?: TgChat;
  from?: TgUser;
  threadId?: number;
  message?: TgMessage;
  command?: { command: string; args: string };
}

const COMMAND_PATTERN = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/;

/**
 * Parses "/command@bot args". A command addressed to another bot (in a group) is not a command
 * for this one. `botUsername` is optional: when unknown, any @suffix is accepted.
 */
export function parseCommand(text: string | undefined, botUsername?: string): { command: string; args: string } | undefined {
  if (!text?.startsWith("/")) return undefined;
  const match = COMMAND_PATTERN.exec(text.trim());
  if (!match) return undefined;
  const [, command = "", target, args = ""] = match;
  if (target && botUsername && target.toLowerCase() !== botUsername.toLowerCase()) return undefined;
  return { command: command.toLowerCase(), args: args.trim() };
}

export function classify(update: TgUpdate, botUsername?: string): Classified | undefined {
  const message = update.message ?? update.edited_message;
  if (message) {
    const result: Classified = { kind: update.message ? "message" : "edited_message", chat: message.chat, message };
    if (message.from) result.from = message.from;
    if (message.message_thread_id !== undefined) result.threadId = message.message_thread_id;
    const command = parseCommand(message.text, botUsername);
    if (command) result.command = command;
    return result;
  }
  const callback = update.callback_query;
  if (callback) {
    const result: Classified = { kind: "callback_query", from: callback.from };
    if (callback.message) {
      result.chat = callback.message.chat;
      result.message = callback.message;
      if (callback.message.message_thread_id !== undefined) result.threadId = callback.message.message_thread_id;
    }
    return result;
  }
  const member = update.my_chat_member ?? update.chat_member;
  if (member) return { kind: update.my_chat_member ? "my_chat_member" : "chat_member", chat: member.chat, from: member.from };
  return undefined;
}

export function extractFiles(message: TgMessage | undefined): HubFile[] {
  if (!message) return [];
  const files: HubFile[] = [];
  const add = (kind: HubFile["kind"], file: { file_id: string; file_unique_id: string; file_size?: number; file_name?: string; mime_type?: string } | undefined) => {
    if (!file) return;
    const entry: HubFile = { kind, fileId: file.file_id, fileUniqueId: file.file_unique_id };
    if (file.file_size !== undefined) entry.fileSize = file.file_size;
    if (file.file_name !== undefined) entry.fileName = file.file_name;
    if (file.mime_type !== undefined) entry.mimeType = file.mime_type;
    files.push(entry);
  };
  // Telegram sends every size of a photo; the last one is the largest.
  add("photo", message.photo?.at(-1));
  add("document", message.document);
  add("video", message.video);
  add("audio", message.audio);
  add("voice", message.voice);
  add("video_note", message.video_note);
  add("animation", message.animation);
  add("sticker", message.sticker);
  return files;
}

type Base = Pick<MessageEvent, "id" | "bot" | "updateId" | "receivedAt" | "update" | "chat" | "from" | "threadId">;

export function baseEvent(bot: string, update: TgUpdate, classified: Classified, now: number): Base {
  const base: Base = { id: `${bot}:${update.update_id}`, bot, updateId: update.update_id, receivedAt: new Date(now).toISOString(), update };
  if (classified.chat) base.chat = classified.chat;
  if (classified.from) base.from = classified.from;
  if (classified.threadId !== undefined) base.threadId = classified.threadId;
  return base;
}

/** Builds the event an app receives for an update routed to it (prompt answers are built in prompts.ts). */
export function buildEvent(bot: string, update: TgUpdate, classified: Classified, now: number, replyToMessageId?: number) {
  const base = baseEvent(bot, update, classified, now);
  switch (classified.kind) {
    case "message":
    case "edited_message": {
      const message = classified.message as TgMessage;
      const edited = classified.kind === "edited_message";
      const files = extractFiles(message);
      if (classified.command) {
        const event: CommandEvent = { ...base, type: "command", edited, message, files, ...classified.command };
        if (replyToMessageId !== undefined) event.replyToMessageId = replyToMessageId;
        return event;
      }
      const event: MessageEvent = { ...base, type: "message", edited, message, files };
      const text = message.text ?? message.caption;
      if (text !== undefined) event.text = text;
      if (replyToMessageId !== undefined) event.replyToMessageId = replyToMessageId;
      return event;
    }
    case "callback_query": {
      const callbackQuery = update.callback_query!;
      const event: CallbackEvent = { ...base, type: "callback", callbackQueryId: callbackQuery.id, data: callbackQuery.data ?? "", callbackQuery };
      if (callbackQuery.message) event.messageId = callbackQuery.message.message_id;
      return event;
    }
    case "my_chat_member":
    case "chat_member": {
      const change = (update.my_chat_member ?? update.chat_member)!;
      const event: MemberEvent = {
        ...base,
        type: "member",
        scope: classified.kind === "my_chat_member" ? "bot" : "user",
        member: change.new_chat_member.user,
        oldStatus: change.old_chat_member.status,
        newStatus: change.new_chat_member.status,
        change,
      };
      return event;
    }
  }
}

// Subset of the Telegram Bot API types (https://core.telegram.org/bots/api#available-types).
// Every object keeps an index signature so fields this subset does not name stay reachable.

export type ChatId = number | string;

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  [key: string]: unknown;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel" | (string & {});
  title?: string;
  username?: string;
  first_name?: string;
  is_forum?: boolean;
  [key: string]: unknown;
}

export interface TgMessageEntity {
  type: string;
  offset: number;
  length: number;
  [key: string]: unknown;
}

export interface TgFileBase {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  [key: string]: unknown;
}

export interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  edit_date?: number;
  text?: string;
  caption?: string;
  entities?: TgMessageEntity[];
  caption_entities?: TgMessageEntity[];
  reply_to_message?: TgMessage;
  photo?: (TgFileBase & { width: number; height: number })[];
  document?: TgFileBase & { file_name?: string; mime_type?: string };
  video?: TgFileBase & { file_name?: string; mime_type?: string };
  audio?: TgFileBase & { file_name?: string; mime_type?: string };
  voice?: TgFileBase & { mime_type?: string };
  video_note?: TgFileBase;
  animation?: TgFileBase & { file_name?: string; mime_type?: string };
  sticker?: TgFileBase;
  [key: string]: unknown;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  inline_message_id?: string;
  chat_instance: string;
  data?: string;
  [key: string]: unknown;
}

export interface TgChatMember {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked" | (string & {});
  user: TgUser;
  [key: string]: unknown;
}

export interface TgChatMemberUpdated {
  chat: TgChat;
  from: TgUser;
  date: number;
  old_chat_member: TgChatMember;
  new_chat_member: TgChatMember;
  [key: string]: unknown;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
  my_chat_member?: TgChatMemberUpdated;
  chat_member?: TgChatMemberUpdated;
  [key: string]: unknown;
}

export interface TgInlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Events delivered by the gateway to apps.

/** Update kinds the gateway subscribes to and can route. */
export const UPDATE_KINDS = ["message", "edited_message", "callback_query", "my_chat_member", "chat_member"] as const;
export type UpdateKind = (typeof UPDATE_KINDS)[number];

/** File metadata extracted from an incoming message; download it through the hub with its fileId. */
export interface HubFile {
  kind: "photo" | "document" | "video" | "audio" | "voice" | "video_note" | "animation" | "sticker";
  fileId: string;
  fileUniqueId: string;
  fileSize?: number;
  fileName?: string;
  mimeType?: string;
}

interface BaseEvent {
  /**
   * Stable identifier: the same Telegram update always produces the same id, so an app
   * can use it as an idempotency key (delivery is at-least-once).
   */
  id: string;
  bot: string;
  updateId: number;
  /** ISO timestamp of the moment the gateway received the update. */
  receivedAt: string;
  chat?: TgChat;
  from?: TgUser;
  /** Forum topic (message_thread_id) the update belongs to, when any. */
  threadId?: number;
  /** Raw Telegram update, for anything the typed fields do not cover. */
  update: TgUpdate;
}

export interface MessageEvent extends BaseEvent {
  type: "message";
  edited: boolean;
  message: TgMessage;
  text?: string;
  files: HubFile[];
  /** Set when the message replies to a message the receiving app sent through the hub. */
  replyToMessageId?: number;
}

export interface CommandEvent extends BaseEvent {
  type: "command";
  edited: boolean;
  message: TgMessage;
  /** Command name without the slash or the @botname suffix, lowercased. */
  command: string;
  /** Text after the command; for `/start <payload>` deep links, the payload. */
  args: string;
  files: HubFile[];
  /** Set when the command replies to a message the receiving app sent through the hub. */
  replyToMessageId?: number;
}

export interface CallbackEvent extends BaseEvent {
  type: "callback";
  callbackQueryId: string;
  data: string;
  messageId?: number;
  callbackQuery: TgCallbackQuery;
}

export interface PromptOptionRef {
  index: number;
  label: string;
  value: string;
  terminal: boolean;
}

export interface AnswerEvent extends BaseEvent {
  type: "answer";
  promptId: string;
  /** "button" for a pressed option, "text" for a reply to a text prompt. */
  kind: "button" | "text";
  option?: PromptOptionRef;
  text?: string;
  /** The user's reply message, for text answers. */
  message?: TgMessage;
  files: HubFile[];
  /** Message that carries the prompt. */
  promptMessageId: number;
  /** True when this answer closed the prompt; no further answer will arrive for it. */
  closed: boolean;
  metadata?: unknown;
}

export interface MemberEvent extends BaseEvent {
  type: "member";
  /** "bot" for my_chat_member (the bot itself was added, removed or blocked), "user" for chat_member. */
  scope: "bot" | "user";
  member: TgUser;
  oldStatus: string;
  newStatus: string;
  change: TgChatMemberUpdated;
}

export type HubEvent = MessageEvent | CommandEvent | CallbackEvent | AnswerEvent | MemberEvent;
export type HubEventType = HubEvent["type"];

// ---------------------------------------------------------------------------
// Outbound API shapes.

/** A button of a hub prompt. `url` makes a link button that produces no event. */
export interface PromptOption {
  label: string;
  /** Value reported in the answer event; defaults to the label. */
  value?: string;
  /** Pressing a terminal option closes the prompt atomically: a double tap cannot fire twice. */
  terminal?: boolean;
  /** Only users holding this role (bot `roles` in the hub config) may press the option. */
  role?: string;
  url?: string;
}

/** Where a call goes: a chat id or @username, or the key of a group declared in the hub configuration. */
export type ChatTarget = { chatId: ChatId; group?: never } | { group: string; chatId?: never };

export type CreatePromptRequest = ChatTarget & {
  text: string;
  threadId?: number;
  parseMode?: "HTML" | "MarkdownV2" | "Markdown";
  /** Buttons: a flat list (one per row) or rows of buttons. Omit for a text prompt. */
  options?: PromptOption[] | PromptOption[][];
  /** Ask for a free-text reply (ForceReply) instead of buttons. */
  input?: { placeholder?: string };
  /** "once" closes on the first answer; "persistent" stays open until closed, a terminal option or the TTL. */
  mode?: "once" | "persistent";
  ttlSeconds?: number;
  /** Role required to answer at all; an option's own `role` adds to it. */
  role?: string;
  silent?: boolean;
  replyToMessageId?: number;
  /** Opaque value echoed back in every answer event. */
  metadata?: unknown;
};

export interface PromptCreated {
  promptId: string;
  messageId: number;
  chatId: number;
  expiresAt: string;
}

export interface UpdatePromptRequest {
  text?: string;
  parseMode?: "HTML" | "MarkdownV2" | "Markdown";
  options?: PromptOption[] | PromptOption[][];
}

export interface ClosePromptRequest {
  /** Replaces the message text; without it, only the buttons are removed. */
  text?: string;
  parseMode?: "HTML" | "MarkdownV2" | "Markdown";
}

export interface PromptStatus {
  promptId: string;
  status: "open" | "closed" | "expired";
  kind: "buttons" | "text";
  mode: "once" | "persistent";
  chatId: number;
  messageId: number;
  expiresAt: string;
}

export interface BroadcastRequest {
  chatIds: ChatId[];
  /** Telegram method used for every chat; defaults to sendMessage. */
  method?: string;
  /** Method parameters without chat_id. */
  params: Record<string, unknown>;
}

export interface BroadcastResult {
  broadcastId: string;
  total: number;
  pending: number;
  sent: number;
  failed: number;
  results: { chatId: ChatId; status: "pending" | "sent" | "failed"; messageId?: number; error?: string }[];
}

/** A bot's state as an app that may use the bot sees it. */
export interface BotStatus {
  bot: string;
  transport: "webhook" | "polling";
  /** What Telegram reports about the bot's webhook (getWebhookInfo); only in webhook mode. */
  webhook?: {
    /** Host (and port) of the URL Telegram calls, without credentials, path or query; null when no webhook is set. */
    host: string | null;
    pendingUpdateCount: number;
    /** ISO time of Telegram's most recent error while delivering an update to the webhook. */
    lastErrorDate?: string;
    lastErrorMessage?: string;
  };
  /** ISO time at which the hub received the bot's last new update; null when none is in the kept history (retentionDays). */
  lastUpdateAt: string | null;
  /** ISO time of the last event of this bot the calling app acknowledged; null when none is in the kept history. */
  lastDeliveryAt: string | null;
}

/** An alert the hub posts to its own alert chat (`alerts` in the hub configuration) as "[<app>] <text>". */
export interface AlertRequest {
  /** 1 to 3500 characters once leading and trailing whitespace is removed. */
  text: string;
  /** Alerts of the same app with the same key within 10 minutes are collapsed into the first; a hash of the text (and image) by default. [A-Za-z0-9:._-], 64 characters at most. */
  key?: string;
  /**
   * A photo sent with sendPhoto, the text as its caption (1024 characters at most with the
   * "[<app>] " prefix): an http(s) URL Telegram downloads, or a local file of 10 MB at most.
   */
  image?: string | AlertImageFile;
}

/** A local image for an alert: its content and the file name Telegram shows. */
export interface AlertImageFile {
  data: Blob | Uint8Array;
  filename: string;
}

export interface AlertResult {
  /** False when an alert of this app with the same key was posted less than 10 minutes ago. */
  sent: boolean;
}

/** Error body shape, aligned with the Telegram Bot API error responses. */
export interface HubErrorBody {
  ok: false;
  error_code: number;
  description: string;
  parameters?: { retry_after?: number; [key: string]: unknown };
}

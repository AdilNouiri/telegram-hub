import { verifyAndParse, type HeadersLike } from "./receiver.ts";
import type {
  AlertRequest,
  AlertResult,
  BotStatus,
  BroadcastRequest,
  BroadcastResult,
  ChatTarget,
  ClosePromptRequest,
  CreatePromptRequest,
  HubEvent,
  PromptCreated,
  PromptOption,
  PromptStatus,
  TgMessage,
  UpdatePromptRequest,
} from "./types.ts";

/** "Markdown" is Telegram's legacy mode, kept for backward compatibility: https://core.telegram.org/bots/api#formatting-options */
export type ParseMode = "HTML" | "MarkdownV2" | "Markdown";

export interface InlineButton {
  text: string;
  /** callback_data; must start with a callback prefix the hub routes to this app, e.g. "rv:approve:42". */
  data?: string;
  url?: string;
}

export type ReplyMarkup =
  | { inline_keyboard: Record<string, unknown>[][] }
  | { keyboard: Record<string, unknown>[][]; [key: string]: unknown }
  | { remove_keyboard: true; selective?: boolean }
  | { force_reply: true; input_field_placeholder?: string; selective?: boolean };

export interface CommonSendOptions {
  /** Bot to use; defaults to the client's `bot` option. */
  bot?: string;
  threadId?: number;
  replyToMessageId?: number;
  /** Deliver without sound (disable_notification). */
  silent?: boolean;
  parseMode?: ParseMode;
  /** Inline keyboard rows; shorthand for replyMarkup.inline_keyboard. */
  buttons?: InlineButton[][];
  replyMarkup?: ReplyMarkup;
  /** Raw Bot API parameters merged last, for anything the typed options do not cover. */
  extra?: Record<string, unknown>;
}

export type SendMessageParams = CommonSendOptions & ChatTarget & { text: string };

export type EditMessageParams = Omit<CommonSendOptions, "threadId" | "replyToMessageId" | "silent"> & ChatTarget & { messageId: number; text: string };

/** A local file to upload through the hub: its content and the file name Telegram shows. */
export interface UploadFile {
  data: Blob | Uint8Array;
  filename: string;
}

export type SendFileParams = CommonSendOptions &
  ChatTarget & {
    /** HTTPS URL, a Telegram file_id, or a local file, uploaded as multipart/form-data. */
    file: string | UploadFile;
    caption?: string;
  };

// Omit on each member of a union: a plain Omit would merge the chatId and group choices into one object type.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface TelegramHubOptions {
  /** Base URL of the gateway, e.g. https://hub.example.com */
  url: string;
  appKey: string;
  /** Needed only to receive events (verifyAndParse); a list accepts old and new secret during a rotation. */
  signingSecret?: string | string[];
  /** Default bot name for calls that do not name one. */
  bot?: string;
  /** How long to wait for the hub: 30 s by default; a call that sends a file waits at least 90 s. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Bot API methods that send one file, uploaded or downloaded by Telegram from a URL; they take longer than other calls. */
export const FILE_METHODS: ReadonlySet<string> = new Set(["sendPhoto", "sendVideo", "sendDocument", "sendAudio", "sendVoice", "sendAnimation"]);

// The hub gives Telegram 60 s to send a file, after up to `rateLimits.maxWaitMs` (10 s by default) of rate limiting.
const FILE_TIMEOUT_MS = 90_000;

export class HubApiError extends Error {
  override readonly name = "HubApiError";
  readonly status: number;
  readonly description: string;
  readonly retryAfter: number | undefined;
  constructor(status: number, description: string, retryAfter?: number) {
    super(`telegram-hub request failed (${status}): ${description}`);
    this.status = status;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

function buildMarkup(options: CommonSendOptions): Record<string, unknown> {
  if (options.replyMarkup) return { reply_markup: options.replyMarkup };
  if (!options.buttons) return {};
  return {
    reply_markup: {
      inline_keyboard: options.buttons.map((row) =>
        row.map((button) => ({
          text: button.text,
          ...(button.data === undefined ? {} : { callback_data: button.data }),
          ...(button.url === undefined ? {} : { url: button.url }),
        })),
      ),
    },
  };
}

/** A group key goes to the hub as `group`, which the hub replaces by the group's chat_id. */
function chatParams(target: ChatTarget): Record<string, unknown> {
  return target.group === undefined ? { chat_id: target.chatId } : { group: target.group };
}

/** The upload as a form: the file, and the other parameters as Telegram takes them in a form (objects as JSON). */
function uploadForm(params: Record<string, unknown>, field: string, file: UploadFile): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) {
    // Skipped like JSON.stringify skips it in a JSON body.
    if (value === undefined) continue;
    form.append(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  form.append(field, file.data instanceof Blob ? file.data : new Blob([file.data as Uint8Array<ArrayBuffer>]), file.filename);
  return form;
}

function commonParams(options: CommonSendOptions): Record<string, unknown> {
  return {
    ...(options.threadId === undefined ? {} : { message_thread_id: options.threadId }),
    ...(options.replyToMessageId === undefined ? {} : { reply_parameters: { message_id: options.replyToMessageId } }),
    ...(options.silent ? { disable_notification: true } : {}),
    ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
    ...buildMarkup(options),
  };
}

export function createTelegramHub(options: TelegramHubOptions) {
  const baseUrl = options.url.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fileTimeoutMs = Math.max(timeoutMs, FILE_TIMEOUT_MS);

  function botName(bot: string | undefined): string {
    const name = bot ?? options.bot;
    if (!name) throw new Error("no bot given: pass `bot` to the call or to createTelegramHub");
    return encodeURIComponent(name);
  }

  async function raw(method: string, path: string, body?: unknown, timeout = timeoutMs): Promise<Response> {
    const response = await doFetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.appKey}`,
        // fetch sets the multipart content-type itself, with the boundary.
        ...(body === undefined || body instanceof FormData ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      let description = response.statusText;
      let retryAfter: number | undefined;
      try {
        const error = (await response.json()) as { description?: string; parameters?: { retry_after?: number } };
        description = error.description ?? description;
        retryAfter = error.parameters?.retry_after;
      } catch {
        // Non-JSON error body: keep the status text.
      }
      throw new HubApiError(response.status, description, retryAfter);
    }
    return response;
  }

  async function request<T>(method: string, path: string, body?: unknown, timeout?: number): Promise<T> {
    const response = await raw(method, path, body, timeout);
    const data = (await response.json()) as { result: T };
    return data.result;
  }

  /** Calls any Bot API method the hub allows, with raw snake_case parameters. */
  function call<T = unknown>(method: string, params: Record<string, unknown>, bot?: string): Promise<T> {
    return request<T>("POST", `/v1/bots/${botName(bot)}/${encodeURIComponent(method)}`, params, FILE_METHODS.has(method) ? fileTimeoutMs : timeoutMs);
  }

  function sendFile(method: "sendPhoto" | "sendVideo" | "sendDocument", field: "photo" | "video" | "document", params: SendFileParams) {
    const { file } = params;
    const body = {
      ...chatParams(params),
      ...(typeof file === "string" ? { [field]: file } : {}),
      ...(params.caption === undefined ? {} : { caption: params.caption }),
      ...commonParams(params),
      ...params.extra,
    };
    if (typeof file === "string") return call<TgMessage>(method, body, params.bot);
    return request<TgMessage>("POST", `/v1/bots/${botName(params.bot)}/${method}`, uploadForm(body, field, file), fileTimeoutMs);
  }

  function createPrompt(request_: CreatePromptRequest & { bot?: string }): Promise<PromptCreated> {
    const { bot, ...body } = request_;
    return request<PromptCreated>("POST", `/v1/bots/${botName(bot)}/prompts`, body);
  }

  return {
    call,

    /** Sends a text message. Plain text longer than Telegram's limit is split by the hub; the last part is returned. */
    send(params: SendMessageParams): Promise<TgMessage> {
      return call<TgMessage>("sendMessage", { ...chatParams(params), text: params.text, ...commonParams(params), ...params.extra }, params.bot);
    },

    edit(params: EditMessageParams): Promise<TgMessage | true> {
      return call<TgMessage | true>(
        "editMessageText",
        { ...chatParams(params), message_id: params.messageId, text: params.text, ...commonParams(params), ...params.extra },
        params.bot,
      );
    },

    /** Answers a callback query (stops the button's loading indicator, optionally shows a notice). */
    answer(params: { callbackQueryId: string; text?: string; showAlert?: boolean; bot?: string }): Promise<true> {
      return call<true>(
        "answerCallbackQuery",
        {
          callback_query_id: params.callbackQueryId,
          ...(params.text === undefined ? {} : { text: params.text }),
          ...(params.showAlert ? { show_alert: true } : {}),
        },
        params.bot,
      );
    },

    sendPhoto(params: SendFileParams): Promise<TgMessage> {
      return sendFile("sendPhoto", "photo", params);
    },

    sendVideo(params: SendFileParams): Promise<TgMessage> {
      return sendFile("sendVideo", "video", params);
    },

    sendDocument(params: SendFileParams): Promise<TgMessage> {
      return sendFile("sendDocument", "document", params);
    },

    deleteMessage(params: ChatTarget & { messageId: number; bot?: string }): Promise<true> {
      return call<true>("deleteMessage", { ...chatParams(params), message_id: params.messageId }, params.bot);
    },

    /** Generic prompt: buttons or free text, one-shot or persistent. Answers arrive as `answer` events. */
    prompt: createPrompt,

    /** One-shot question with buttons; every option is terminal. */
    ask(params: DistributiveOmit<CreatePromptRequest, "mode" | "input" | "options"> & { options: (string | PromptOption)[]; bot?: string }) {
      const options = params.options.map((option) => (typeof option === "string" ? { label: option } : option));
      return createPrompt({ ...params, options, mode: "once" });
    },

    /** One-shot free-text question (ForceReply); the user's reply arrives as an `answer` event of kind "text". */
    askText(params: DistributiveOmit<CreatePromptRequest, "mode" | "options" | "input"> & { placeholder?: string; bot?: string }) {
      const { placeholder, ...rest } = params;
      return createPrompt({ ...rest, mode: "once", input: placeholder === undefined ? {} : { placeholder } });
    },

    updatePrompt(promptId: string, update: UpdatePromptRequest): Promise<PromptStatus> {
      return request<PromptStatus>("PATCH", `/v1/prompts/${encodeURIComponent(promptId)}`, update);
    },

    closePrompt(promptId: string, close: ClosePromptRequest = {}): Promise<PromptStatus> {
      return request<PromptStatus>("POST", `/v1/prompts/${encodeURIComponent(promptId)}/close`, close);
    },

    getPrompt(promptId: string): Promise<PromptStatus> {
      return request<PromptStatus>("GET", `/v1/prompts/${encodeURIComponent(promptId)}`);
    },

    /** Queues one message per chat; the hub sends them respecting Telegram's rate limits. */
    broadcast(params: BroadcastRequest & { bot?: string }): Promise<BroadcastResult> {
      const { bot, ...body } = params;
      return request<BroadcastResult>("POST", `/v1/bots/${botName(bot)}/broadcasts`, body);
    },

    getBroadcast(broadcastId: string): Promise<BroadcastResult> {
      return request<BroadcastResult>("GET", `/v1/broadcasts/${encodeURIComponent(broadcastId)}`);
    },

    /** The bot's transport, the webhook state Telegram reports, and the last update and last delivery to this app. */
    status(bot?: string): Promise<BotStatus> {
      return request<BotStatus>("GET", `/v1/bots/${botName(bot)}/status`);
    },

    /** Posts "[<app>] <text>" to the hub's alert chat with the hub's alert bot; `sent` is false when the same key was posted less than 10 minutes ago. */
    alert(params: AlertRequest): Promise<AlertResult> {
      const { image, ...fields } = params;
      if (image === undefined || typeof image === "string") return request<AlertResult>("POST", "/v1/alerts", params);
      return request<AlertResult>("POST", "/v1/alerts", uploadForm(fields, "image", image), fileTimeoutMs);
    },

    /** Downloads a file received in an event; the hub keeps the bot token. */
    async downloadFile(fileId: string, bot?: string): Promise<Uint8Array> {
      const response = await raw("GET", `/v1/bots/${botName(bot)}/files/${encodeURIComponent(fileId)}`);
      return new Uint8Array(await response.arrayBuffer());
    },

    /** Verifies and parses an event delivered by the hub. Requires `signingSecret`. */
    verifyAndParse(headers: HeadersLike, rawBody: string | Uint8Array): HubEvent {
      if (!options.signingSecret) throw new Error("signingSecret is required to receive events");
      return verifyAndParse({ signingSecret: options.signingSecret }, headers, rawBody);
    },
  };
}

export type TelegramHub = ReturnType<typeof createTelegramHub>;

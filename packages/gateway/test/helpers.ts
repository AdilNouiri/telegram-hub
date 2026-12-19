import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { parseConfig } from "../src/config.ts";
import { createHub, type Hub } from "../src/hub.ts";
import { createLogger } from "../src/log.ts";

export const BOT_TOKEN = "123456:TEST-placeholder-token-not-real-000000";
export const WEBHOOK_MASTER = "webhook-master-secret-for-tests-only-000";
export const SIGNING_SECRET = "signing-secret-for-tests-only-0000000000";
export const ADMIN_KEY = "admin-key-for-tests-only-00000000000000";
export const APP_KEY = "thk_test_app_key_placeholder";
export const OTHER_APP_KEY = "thk_test_other_app_key_placeholder";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function rawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function body(req: IncomingMessage): Promise<string> {
  return (await rawBody(req)).toString("utf8");
}

export interface TelegramCall {
  token: string;
  method: string;
  /** JSON parameters, or the text fields of a multipart/form-data request. */
  params: Record<string, unknown>;
  /** The files of a multipart/form-data request, by field name. */
  files?: Record<string, { name: string; bytes: Buffer }>;
}

/** Local stand-in for the Bot API: records calls, answers with plausible results, can inject errors. */
export async function startFakeTelegram() {
  const calls: TelegramCall[] = [];
  const pendingUpdates: TgUpdate[] = [];
  const failures = new Map<string, { error_code: number; description: string; retry_after?: number }[]>();
  const held = new Map<string, Promise<void>>();
  const dropped = new Set<string>();
  let webhookInfo: Record<string, unknown> = { url: "", pending_update_count: 0 };
  let nextMessageId = 100;
  const server = createServer(async (req, res) => {
    const url = req.url ?? "";
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (file) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "11" });
      res.end("hello-file!");
      return;
    }
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(url);
    const raw = await rawBody(req);
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    const [, token = "", method = ""] = match;
    const contentType = req.headers["content-type"] ?? "";
    let params: Record<string, unknown> = {};
    if (contentType.startsWith("multipart/form-data")) {
      const form = await new Request("http://telegram.test/", { method: "POST", headers: { "content-type": contentType }, body: raw }).formData();
      const files: NonNullable<TelegramCall["files"]> = {};
      for (const [key, value] of form) {
        if (typeof value === "string") params[key] = value;
        else files[key] = { name: value.name, bytes: Buffer.from(await value.arrayBuffer()) };
      }
      calls.push({ token, method, params, files });
    } else {
      if (raw.length > 0) params = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      calls.push({ token, method, params });
    }
    const reply = (payload: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    await held.get(method);
    if (dropped.delete(method)) return void req.socket.destroy();
    const failure = failures.get(method)?.shift();
    if (failure) {
      const { retry_after, ...rest } = failure;
      return reply({ ok: false, ...rest, ...(retry_after === undefined ? {} : { parameters: { retry_after } }) });
    }
    // Telegram answers with a numeric chat id even when the request gave a string, as multipart fields always are.
    const chatId = typeof params.chat_id === "string" && /^-?\d+$/.test(params.chat_id) ? Number(params.chat_id) : (params.chat_id as number);
    const chat = { id: chatId, type: typeof chatId === "number" && chatId < 0 ? "supergroup" : "private" };
    const message = () => ({ message_id: nextMessageId++, chat, date: Math.floor(Date.now() / 1000), text: params.text });
    switch (method) {
      case "getMe":
        return reply({ ok: true, result: { id: 1, is_bot: true, first_name: "Hub test", username: "hub_test_bot" } });
      case "getWebhookInfo":
        return reply({ ok: true, result: webhookInfo });
      case "getUpdates": {
        const offset = Number(params.offset ?? 0);
        const deadline = Date.now() + Math.min(Number(params.timeout ?? 0) * 1000, 200);
        while (Date.now() < deadline && !pendingUpdates.some((update) => update.update_id >= offset)) await sleep(10);
        return reply({ ok: true, result: pendingUpdates.filter((update) => update.update_id >= offset) });
      }
      case "getFile":
        return reply({ ok: true, result: { file_id: params.file_id, file_unique_id: "u1", file_size: 11, file_path: "documents/file_1.bin" } });
      case "sendMediaGroup":
        return reply({ ok: true, result: [message(), message()] });
      case "getForumTopicIconStickers":
        return reply({
          ok: true,
          result: [
            { emoji: "\u{1F4A1}", custom_emoji_id: "icon-bulb" },
            { emoji: "❗️", custom_emoji_id: "icon-bang" },
          ],
        });
      case "createForumTopic":
        // A topic's id is the id of the service message that creates it.
        return reply({ ok: true, result: { message_thread_id: nextMessageId++, name: params.name, icon_color: 7322096 } });
      case "editMessageText":
      case "editMessageReplyMarkup":
        return reply({ ok: true, result: { message_id: params.message_id, chat, date: 0, text: params.text } });
      default:
        if (method.startsWith("send") || method === "copyMessage") return reply({ ok: true, result: message() });
        return reply({ ok: true, result: true });
    }
  });
  const url = await listen(server);
  return {
    url,
    calls,
    pendingUpdates,
    /** Makes the next call(s) to `method` fail with these errors, in order. */
    failNext(method: string, ...errors: { error_code: number; description: string; retry_after?: number }[]) {
      failures.set(method, [...(failures.get(method) ?? []), ...errors]);
    },
    /** Closes the connection of the next call to `method` without an answer (the call is recorded). */
    dropNext(method: string) {
      dropped.add(method);
    },
    /** Holds the answers to `method` (the calls are recorded) until the returned function is called. */
    hold(method: string): () => void {
      let release = () => {};
      held.set(method, new Promise<void>((resolve) => (release = resolve)));
      return () => {
        held.delete(method);
        release();
      };
    },
    /** Replaces what getWebhookInfo answers. */
    setWebhookInfo(info: Record<string, unknown>) {
      webhookInfo = info;
    },
    callsTo(method: string) {
      return calls.filter((call) => call.method === method);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export type FakeTelegram = Awaited<ReturnType<typeof startFakeTelegram>>;

export interface ReceivedRequest {
  headers: IncomingMessage["headers"];
  body: string;
}

/** Fake app: records the events the hub delivers and answers with the queued statuses (200 by default). */
export async function startFakeApp() {
  const received: ReceivedRequest[] = [];
  const statuses: number[] = [];
  const server = createServer(async (req, res) => {
    received.push({ headers: req.headers, body: await body(req) });
    res.writeHead(statuses.shift() ?? 200).end("{}");
  });
  const url = await listen(server);
  return {
    url,
    received,
    statuses,
    events: () => received.map((request) => JSON.parse(request.body) as Record<string, unknown> & { type: string; id: string }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export type FakeApp = Awaited<ReturnType<typeof startFakeApp>>;

export const ENV = {
  OPS_BOT_TOKEN: BOT_TOKEN,
  HUB_WEBHOOK_SECRET: WEBHOOK_MASTER,
  OPS_SIGNING_SECRET: SIGNING_SECRET,
  HUB_ADMIN_KEY: ADMIN_KEY,
  OPS_APP_KEY: APP_KEY,
  OTHER_APP_KEY: OTHER_APP_KEY,
};

export const OWNER = 111;
export const MEMBER = 222;
export const STRANGER = 999;
export const GROUP = -1001;
/** Chat reserved to flood-wait tests, whose penalty would slow down other tests. */
export const FLOOD_CHAT = -1002;

export function baseConfig(appUrl: string, overrides: Record<string, unknown> = {}) {
  return {
    publicUrl: "https://hub.example.com",
    bots: {
      ops: {
        tokenEnv: "OPS_BOT_TOKEN",
        access: { chats: [OWNER, MEMBER, GROUP, FLOOD_CHAT] },
        roles: { admin: [OWNER] },
        routes: [
          { command: "status", description: "Service status", app: "ops" },
          { callbackPrefix: "rv", app: "ops" },
          { update: ["my_chat_member"], app: ["ops", "other"] },
          { app: "ops" },
        ],
      },
    },
    apps: {
      ops: { keyEnv: "OPS_APP_KEY", bots: ["ops"], deliveryUrl: `${appUrl}/events`, signingSecretEnv: "OPS_SIGNING_SECRET" },
      other: { keyEnv: "OTHER_APP_KEY", bots: ["ops"], deliveryUrl: `${appUrl}/other`, signingSecretEnv: "OPS_SIGNING_SECRET" },
    },
    options: { retryBaseMs: 5, retryMaxMs: 20, maxDeliveryAttempts: 3, rateLimits: { perChatPerSecond: 1000, perGroupPerMinute: 60000, globalPerSecond: 1000 } },
    ...overrides,
  };
}

export interface TestHub {
  hub: Hub;
  url: string;
  logs: string[];
  /** Runs the queue until no job is due within a short horizon. */
  drain(): Promise<void>;
  webhook(update: TgUpdate, secret?: string | null): Promise<Response>;
  api(method: string, path: string, body?: unknown, key?: string): Promise<{ status: number; body: any }>;
  close(): Promise<void>;
}

export async function startHub(telegram: FakeTelegram, rawConfig: unknown, env: Record<string, string> = ENV, now?: () => number, dbPath = ":memory:"): Promise<TestHub> {
  const logs: string[] = [];
  const config = parseConfig(rawConfig, env);
  const hub = createHub(config, {
    dbPath,
    telegramApiUrl: telegram.url,
    logger: createLogger("debug", (line) => logs.push(line)),
    pollTimeoutSeconds: 1,
    ...(now ? { now } : {}),
  });
  const server = await hub.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    hub,
    url,
    logs,
    async drain() {
      for (let round = 0; round < 50; round++) {
        await Promise.allSettled(hub.ctx.background);
        await hub.queue.drain();
        const next = hub.ctx.store.nextDueAt();
        if (next === undefined || next - Date.now() > 200) return;
        await sleep(Math.max(1, next - Date.now()));
      }
    },
    webhook(update, secret) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      const token = secret === undefined ? config.bots.get("ops")!.webhookSecret : secret;
      if (token !== null) headers["x-telegram-bot-api-secret-token"] = token;
      return fetch(`${url}/telegram/ops/webhook`, { method: "POST", headers, body: JSON.stringify(update) });
    },
    async api(method, path, payload, key = APP_KEY) {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      const text = await response.text();
      return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text };
    },
    close: () => hub.stop(),
  };
}

let updateCounter = 1000;

export function messageUpdate(text: string, options: { chatId?: number; userId?: number; threadId?: number; replyTo?: number; edited?: boolean; extra?: Record<string, unknown> } = {}): TgUpdate {
  const chatId = options.chatId ?? OWNER;
  const message: Record<string, unknown> = {
    message_id: updateCounter,
    from: { id: options.userId ?? (chatId > 0 ? chatId : OWNER), is_bot: false, first_name: "Alice" },
    chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
    date: 1,
    text,
    ...options.extra,
  };
  if (options.threadId !== undefined) message.message_thread_id = options.threadId;
  if (options.replyTo !== undefined) message.reply_to_message = { message_id: options.replyTo, chat: message.chat, date: 1, from: { id: 1, is_bot: true, first_name: "Hub test" } };
  return { update_id: updateCounter++, [options.edited ? "edited_message" : "message"]: message } as TgUpdate;
}

export function callbackUpdate(data: string, options: { chatId?: number; userId?: number; messageId?: number; text?: string; callbackId?: string } = {}): TgUpdate {
  const chatId = options.chatId ?? OWNER;
  const id = updateCounter++;
  return {
    update_id: id,
    callback_query: {
      id: options.callbackId ?? `cb-${id}`,
      from: { id: options.userId ?? OWNER, is_bot: false, first_name: "Alice" },
      chat_instance: "ci",
      data,
      message: { message_id: options.messageId ?? 1, chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" }, date: 1, text: options.text ?? "Question" },
    },
  };
}

export function memberUpdate(chatId: number, newStatus: string): TgUpdate {
  return {
    update_id: updateCounter++,
    my_chat_member: {
      chat: { id: chatId, type: "private" },
      from: { id: chatId, is_bot: false, first_name: "Alice" },
      date: 1,
      old_chat_member: { status: "member", user: { id: 1, is_bot: true, first_name: "Hub test" } },
      new_chat_member: { status: newStatus, user: { id: 1, is_bot: true, first_name: "Hub test" } },
    },
  };
}

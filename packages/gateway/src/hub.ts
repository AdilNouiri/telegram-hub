import { createServer, type Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { createRequestHandler, type AdminActions } from "./api.ts";
import type { BotConfig, HubConfig } from "./config.ts";
import { emptyMetrics, raiseAlert, type BotRuntime, type HubContext } from "./context.ts";
import { ingest, runEffects } from "./ingest.ts";
import { createLogger, type Logger } from "./log.ts";
import { expirePrompts } from "./prompts.ts";
import { Queue } from "./queue.ts";
import { RateLimiter } from "./rate-limit.ts";
import { Store } from "./store.ts";
import { createTelegramClient, TelegramError, TelegramNetworkError } from "./telegram.ts";

export { ConfigError, loadConfig, parseConfig, type HubConfig } from "./config.ts";
export { createLogger, type Logger } from "./log.ts";

export interface HubDependencies {
  dbPath: string;
  logger?: Logger;
  /** Bot API base URL; a local Bot API server or a test double can replace the default. */
  telegramApiUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Long-polling timeout in seconds; tests shorten it. */
  pollTimeoutSeconds?: number;
  /** Waits before each new try of a bot's startup setup after a network error; tests shorten them. */
  setupRetryDelaysMs?: readonly number[];
}

const POLL_HTTP_MARGIN_MS = 10_000;
const SETUP_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 5 * 60_000];
const MAINTENANCE_INTERVAL_MS = 60_000;
const WEBHOOK_CHECK_INTERVAL_MS = 5 * 60_000;

// getWebhookInfo: https://core.telegram.org/bots/api#getwebhookinfo
interface WebhookInfo {
  url?: string;
  pending_update_count?: number;
  last_error_date?: number;
  last_error_message?: string;
}

/** Update types the hub subscribes to; chat_member is only delivered when asked for explicitly. */
export function allowedUpdates(bot: BotConfig): string[] {
  const kinds = ["message", "edited_message", "callback_query", "my_chat_member"];
  if (bot.routes.some((route) => route.updates?.includes("chat_member"))) kinds.push("chat_member");
  return kinds;
}

export function webhookUrl(config: HubConfig, bot: string): string {
  return `${config.publicUrl}/telegram/${encodeURIComponent(bot)}/webhook`;
}

export function botCommands(bot: BotConfig): { command: string; description: string }[] {
  return bot.routes.filter((route) => route.description && route.commands?.[0]).map((route) => ({ command: route.commands![0]!, description: route.description! }));
}

export function createHub(config: HubConfig, deps: HubDependencies) {
  const log = deps.logger ?? createLogger();
  const fetchImpl = deps.fetch ?? fetch;
  const apiUrl = deps.telegramApiUrl ?? "https://api.telegram.org";
  const store = new Store(deps.dbPath);
  const now = deps.now ?? Date.now;
  store.interruptGroupTopics(now());
  const bots = new Map<string, BotRuntime>();
  for (const bot of config.bots.values()) {
    log.addSecret(bot.token);
    if (bot.webhookSecret) log.addSecret(bot.webhookSecret);
    bots.set(bot.name, { config: bot, client: createTelegramClient(bot.token, apiUrl, fetchImpl) });
  }
  for (const app of config.apps.values()) if (app.signingSecret) log.addSecret(app.signingSecret);
  if (config.adminKey) log.addSecret(config.adminKey);

  let queue: Queue | undefined;
  const ctx: HubContext = {
    config,
    store,
    log,
    limiter: new RateLimiter(config.options.rateLimits, now),
    bots,
    metrics: emptyMetrics(),
    now,
    fetch: fetchImpl,
    kickQueue: () => queue?.kick(),
    background: new Set(),
  };
  queue = new Queue(ctx);
  const startedAt = now();
  const polling = new AbortController();
  const pollers: Promise<void>[] = [];
  const timers: NodeJS.Timeout[] = [];
  let server: Server | undefined;

  async function setWebhook(botName: string) {
    const bot = bots.get(botName)!;
    if (!config.publicUrl) throw new Error("publicUrl is not configured");
    // setWebhook: https://core.telegram.org/bots/api#setwebhook
    return bot.client.call("setWebhook", { url: webhookUrl(config, botName), secret_token: bot.config.webhookSecret, allowed_updates: allowedUpdates(bot.config) });
  }

  async function deleteWebhook(botName: string, dropPending: boolean) {
    return bots.get(botName)!.client.call("deleteWebhook", { drop_pending_updates: dropPending });
  }

  async function syncCommands(botName: string) {
    const bot = bots.get(botName)!;
    const commands = botCommands(bot.config);
    if (commands.length === 0) return bot.client.call("deleteMyCommands", {});
    return bot.client.call("setMyCommands", { commands });
  }

  async function botsStatus() {
    const result: Record<string, unknown> = {};
    for (const [name, bot] of bots) {
      const entry: Record<string, unknown> = { transport: bot.config.transport };
      try {
        const me = await bot.client.call<{ id: number; username?: string }>("getMe");
        entry.id = me.id;
        entry.username = me.username;
        const info = await bot.client.call<Record<string, unknown>>("getWebhookInfo");
        entry.webhook = {
          url: info.url,
          pendingUpdateCount: info.pending_update_count,
          lastErrorDate: info.last_error_date,
          lastErrorMessage: info.last_error_message,
          maxConnections: info.max_connections,
          allowedUpdates: info.allowed_updates,
        };
      } catch (error) {
        entry.error = (error as Error).message;
      }
      result[name] = entry;
    }
    return result;
  }

  function metrics() {
    const queueCounts: Record<string, Record<string, number>> = {};
    for (const row of store.jobCounts()) (queueCounts[row.kind] ??= {})[row.status] = row.count;
    const botStates: Record<string, unknown> = {};
    for (const [name, bot] of bots) {
      botStates[name] = {
        transport: bot.config.transport,
        username: bot.username,
        lastUpdateAt: bot.lastUpdateAt ? new Date(bot.lastUpdateAt).toISOString() : undefined,
        lastError: bot.lastError ? { at: new Date(bot.lastError.at).toISOString(), message: bot.lastError.message } : undefined,
      };
    }
    return {
      uptimeSeconds: Math.round((now() - startedAt) / 1000),
      rssBytes: process.memoryUsage.rss(),
      heapUsedBytes: process.memoryUsage().heapUsed,
      counters: { ...ctx.metrics },
      queue: queueCounts,
      bots: botStates,
    };
  }

  const admin: AdminActions = { botsStatus, setWebhook, deleteWebhook, syncCommands, metrics };
  const handler = createRequestHandler(ctx, admin);

  async function pollLoop(bot: BotRuntime): Promise<void> {
    const name = bot.config.name;
    const signal = polling.signal;
    const timeout = deps.pollTimeoutSeconds ?? 25;
    try {
      // getUpdates does not work while a webhook is set: https://core.telegram.org/bots/api#getupdates
      await bot.client.call("deleteWebhook", { drop_pending_updates: false }, { signal });
    } catch (error) {
      if (!signal.aborted) log.warn("deleteWebhook before polling failed", { bot: name, error });
    }
    let offset = Number(store.getValue(`offset:${name}`) ?? 0);
    let backoff = 1_000;
    while (!signal.aborted) {
      try {
        const updates = await bot.client.call<TgUpdate[]>(
          "getUpdates",
          { offset, timeout, allowed_updates: allowedUpdates(bot.config) },
          { signal, timeoutMs: timeout * 1000 + POLL_HTTP_MARGIN_MS },
        );
        delete bot.apiFailingSince;
        for (const update of updates) {
          await runEffects(ingest(ctx, name, update));
          offset = update.update_id + 1;
          store.setValue(`offset:${name}`, String(offset));
        }
        backoff = 1_000;
      } catch (error) {
        if (signal.aborted) break;
        bot.lastError = { at: now(), message: (error as Error).message };
        bot.apiFailingSince ??= now();
        if (error instanceof TelegramError && error.errorCode === 409) {
          raiseAlert(ctx, `poll-conflict:${name}`, `bot ${name}: another process is polling this bot or a webhook is set (409 Conflict)`);
        } else {
          log.warn("getUpdates failed", { bot: name, error });
        }
        await sleep(backoff, undefined, { signal }).catch(() => undefined);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  async function checkWebhooks(): Promise<void> {
    for (const [name, bot] of bots) {
      if (bot.config.transport !== "webhook") continue;
      let info: WebhookInfo;
      try {
        info = await bot.client.call<WebhookInfo>("getWebhookInfo");
        delete bot.apiFailingSince;
        if (info.last_error_date && info.last_error_date !== bot.lastWebhookErrorDate) {
          bot.lastWebhookErrorDate = info.last_error_date;
          bot.lastError = { at: info.last_error_date * 1000, message: `webhook: ${info.last_error_message ?? "unknown error"}` };
          raiseAlert(ctx, `webhook:${name}`, `bot ${name}: Telegram reports a webhook delivery error: ${info.last_error_message ?? "unknown"} (pending updates: ${info.pending_update_count ?? "?"})`);
        }
      } catch (error) {
        bot.apiFailingSince ??= now();
        log.warn("getWebhookInfo failed", { bot: name, error });
        continue;
      }
      if (info.url !== webhookUrl(config, name)) await restoreWebhook(name, info);
    }
  }

  async function restoreWebhook(name: string, info: WebhookInfo): Promise<void> {
    // Only the host: the path or query of a URL set by someone else could hold a secret.
    const found = info.url ? `the webhook points to another URL (host ${URL.parse(info.url)?.host}) than the hub's` : "Telegram has no webhook for this bot";
    let outcome = "the hub set it again";
    try {
      await setWebhook(name);
    } catch (error) {
      outcome = `setting it again failed: ${(error as Error).message}`;
    }
    const detail = `${found} (pending updates: ${info.pending_update_count ?? "?"}); ${outcome}`;
    bots.get(name)!.lastError = { at: now(), message: `webhook: ${detail}` };
    raiseAlert(ctx, `webhook-url:${name}`, `bot ${name}: ${detail}`);
  }

  async function maintenance(): Promise<void> {
    try {
      await expirePrompts(ctx);
      store.prune(now() - config.options.retentionDays * 24 * 3600_000);
    } catch (error) {
      log.error("maintenance failed", { error });
    }
  }

  async function setupBot(name: string, bot: BotRuntime): Promise<void> {
    const me = await bot.client.call<{ first_name: string; username?: string }>("getMe");
    if (me.username) bot.username = me.username;
    bot.firstName = me.first_name;
    if (bot.config.transport === "webhook") await setWebhook(name);
    if (botCommands(bot.config).length > 0) await syncCommands(name);
    log.info("bot ready", { bot: name, username: bot.username, transport: bot.config.transport });
  }

  function setupFailed(name: string, bot: BotRuntime, error: unknown): void {
    bot.lastError = { at: now(), message: (error as Error).message };
    log.error("bot setup failed; the hub keeps running and retries webhook/commands on the admin endpoints", { bot: name, error });
    raiseAlert(ctx, `setup:${name}`, `bot ${name}: setup failed at startup: ${(error as Error).message}`);
  }

  /** A network error at boot is usually brief: the setup is tried again before anyone is alerted. */
  async function retrySetup(name: string, bot: BotRuntime, firstError: unknown): Promise<void> {
    const signal = polling.signal;
    let error = firstError;
    for (const delay of deps.setupRetryDelaysMs ?? SETUP_RETRY_DELAYS_MS) {
      const setupError = { at: now(), message: (error as Error).message };
      bot.lastError = setupError;
      log.warn("bot setup failed on a network error; retrying", { bot: name, error, retryInMs: delay });
      await sleep(delay, undefined, { signal }).catch(() => undefined);
      if (signal.aborted) return;
      try {
        await setupBot(name, bot);
        if (bot.lastError === setupError) delete bot.lastError;
        return;
      } catch (next) {
        error = next;
        if (!(next instanceof TelegramNetworkError)) break;
      }
    }
    setupFailed(name, bot, error);
  }

  async function start(): Promise<void> {
    for (const [name, bot] of bots) {
      try {
        await setupBot(name, bot);
      } catch (error) {
        if (error instanceof TelegramNetworkError) pollers.push(retrySetup(name, bot, error));
        else setupFailed(name, bot, error);
      }
      if (bot.config.transport === "polling") pollers.push(pollLoop(bot));
    }
    queue!.start();
    timers.push(setInterval(() => void maintenance(), MAINTENANCE_INTERVAL_MS));
    timers.push(setInterval(() => void checkWebhooks(), WEBHOOK_CHECK_INTERVAL_MS));
    for (const timer of timers) timer.unref();
  }

  async function listen(port: number, host = "0.0.0.0"): Promise<Server> {
    server = createServer((req, res) => {
      handler(req, res).catch((error: unknown) => {
        log.error("request handler failed", { method: req.method, path: req.url, error });
        res.destroy();
      });
    });
    server.requestTimeout = 60_000;
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(port, host, () => resolve());
    });
    return server;
  }

  async function stop(): Promise<void> {
    polling.abort();
    for (const timer of timers) clearInterval(timer);
    if (server) {
      server.closeIdleConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await Promise.allSettled(pollers);
    await Promise.allSettled(ctx.background);
    await queue!.stop();
    store.close();
  }

  return { ctx, handler, queue, start, listen, stop, setWebhook, deleteWebhook, syncCommands, botsStatus, metrics, maintenance, checkWebhooks };
}

export type Hub = ReturnType<typeof createHub>;

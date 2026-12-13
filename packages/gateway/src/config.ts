import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { UPDATE_KINDS, type UpdateKind } from "@adilnouiri/telegram-hub-sdk";

export interface Access {
  chats?: number[];
  users?: number[];
  roles?: string[];
}

export interface Route {
  apps: string[];
  commands?: string[];
  description?: string;
  startPayload?: string;
  callbackPrefix?: string;
  chats?: number[];
  /** Keys of declared groups; the route matches their chats. */
  groups?: string[];
  threads?: number[];
  updates?: UpdateKind[];
  access?: Access;
}

export type Transport = "webhook" | "polling";

export interface BotConfig {
  name: string;
  tokenEnv: string;
  token: string;
  transport: Transport;
  /** Derived per bot from HUB_WEBHOOK_SECRET; empty in polling mode. */
  webhookSecret: string;
  access?: Access;
  /** One emoji of Telegram's free topic icon set, put on the forum topics the hub creates for the bot. */
  topicIcon?: string;
  roles: Record<string, number[]>;
  routes: Route[];
}

/** A Telegram group known by a key. */
export interface GroupConfig {
  key: string;
  chatId?: number;
  title?: string;
  /** Bots expected in the group; `tg-hub groups` compares them with the bots actually in it. */
  bots: string[];
  /** Forum topic (`message_thread_id`) of each bot that has one in the group. */
  threads?: Map<string, number>;
}

export interface AppConfig {
  name: string;
  /** SHA-256 of every key the app may present (several during a rotation). */
  keyHashes: Buffer[];
  bots: string[];
  deliveryUrl?: string;
  signingSecret?: string;
}

export interface RateLimitOptions {
  perChatPerSecond: number;
  perGroupPerMinute: number;
  globalPerSecond: number;
  /** Longest a synchronous API call waits for a rate-limit slot before answering 429 to the app. */
  maxWaitMs: number;
}

export interface HubOptions {
  maxDeliveryAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
  deliveryTimeoutMs: number;
  promptTtlSeconds: number;
  maxPromptTtlSeconds: number;
  maxDownloadBytes: number;
  retentionDays: number;
  extraMethods: string[];
  rateLimits: RateLimitOptions;
}

export interface HubConfig {
  publicUrl?: string;
  bots: Map<string, BotConfig>;
  apps: Map<string, AppConfig>;
  groups: Map<string, GroupConfig>;
  alerts?: { bot: string; chatId: number; threadId?: number };
  adminKey?: string;
  options: HubOptions;
}

export const DEFAULT_OPTIONS: HubOptions = {
  // With the 2 s base and the 15 min ceiling, 40 attempts span 7 h 47 min of retries (at least 6 h 13 min
  // with the lowest jitter), so an app can stay down through a failed deploy before its events become dead letters.
  maxDeliveryAttempts: 40,
  retryBaseMs: 2_000,
  retryMaxMs: 15 * 60_000,
  deliveryTimeoutMs: 10_000,
  promptTtlSeconds: 24 * 3600,
  maxPromptTtlSeconds: 7 * 24 * 3600,
  // getFile serves files of up to 20 MB: https://core.telegram.org/bots/api#getfile
  maxDownloadBytes: 20 * 1024 * 1024,
  retentionDays: 7,
  extraMethods: [],
  // https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this
  rateLimits: { perChatPerSecond: 1, perGroupPerMinute: 20, globalPerSecond: 30, maxWaitMs: 10_000 },
};

/** Methods the hub owns: apps can never call them, even through `extraMethods`. */
export const HUB_OWNED_METHODS = new Set([
  "getupdates",
  "setwebhook",
  "deletewebhook",
  "getwebhookinfo",
  "setmycommands",
  "deletemycommands",
  "getfile",
  "logout",
  "close",
]);

export const RESERVED_CALLBACK_PREFIX = "h";

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PREFIX_PATTERN = /^[A-Za-z0-9_-]{1,16}$/;
// BotCommand.command: 1-32 characters, lowercase English letters, digits and underscores.
const COMMAND_PATTERN = /^[a-z0-9_]{1,32}$/;
const START_PAYLOAD_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const METHOD_PATTERN = /^[a-zA-Z]{1,64}$/;

export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid hub configuration:\n  - ${problems.join("\n  - ")}`);
    this.problems = problems;
  }
}

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Webhook secret_token for a bot: 64 hex characters, inside the 1-256 [A-Za-z0-9_-] range Telegram accepts. */
export function deriveWebhookSecret(masterSecret: string, bot: string): string {
  return createHmac("sha256", masterSecret).update(`webhook:${bot}`).digest("hex");
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toList<T>(value: T | T[] | undefined): T[] | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value : [value];
}

class Checker {
  readonly problems: string[] = [];
  fail(path: string, message: string): void {
    this.problems.push(`${path}: ${message}`);
  }
  allowedKeys(path: string, value: Json, keys: string[]): void {
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) this.fail(`${path}.${key}`, `unknown key (allowed: ${keys.join(", ")})`);
    }
  }
  string(path: string, value: unknown, pattern?: RegExp): string | undefined {
    if (typeof value !== "string" || value === "") {
      this.fail(path, "must be a non-empty string");
      return undefined;
    }
    if (pattern && !pattern.test(value)) {
      this.fail(path, `must match ${pattern}`);
      return undefined;
    }
    return value;
  }
  integers(path: string, value: unknown): number[] | undefined {
    const list = toList(value);
    if (list === undefined) return undefined;
    if (!list.every((item) => Number.isSafeInteger(item))) {
      this.fail(path, "must be an integer or a list of integers");
      return undefined;
    }
    return list as number[];
  }
  strings(path: string, value: unknown, pattern?: RegExp): string[] | undefined {
    const list = toList(value);
    if (list === undefined) return undefined;
    const result: string[] = [];
    list.forEach((item, index) => {
      const checked = this.string(`${path}[${index}]`, item, pattern);
      if (checked !== undefined) result.push(checked);
    });
    return result;
  }
  positive(path: string, value: unknown, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !(value > 0)) {
      this.fail(path, "must be a positive number");
      return fallback;
    }
    return value;
  }
}

function parseAccess(check: Checker, path: string, value: unknown): Access | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    check.fail(path, "must be an object");
    return undefined;
  }
  check.allowedKeys(path, value, ["chats", "users", "roles"]);
  const access: Access = {};
  const chats = check.integers(`${path}.chats`, value.chats);
  const users = check.integers(`${path}.users`, value.users);
  const roles = check.strings(`${path}.roles`, value.roles);
  if (chats) access.chats = chats;
  if (users) access.users = users;
  if (roles) access.roles = roles;
  return access;
}

function parseRoute(check: Checker, path: string, value: unknown): Route | undefined {
  if (!isObject(value)) {
    check.fail(path, "must be an object");
    return undefined;
  }
  check.allowedKeys(path, value, ["app", "command", "description", "startPayload", "callbackPrefix", "chat", "group", "thread", "update", "access"]);
  const apps = check.strings(`${path}.app`, value.app, NAME_PATTERN);
  if (!apps || apps.length === 0) {
    if (value.app === undefined) check.fail(`${path}.app`, "is required");
    return undefined;
  }
  const route: Route = { apps };
  const commands = check.strings(`${path}.command`, value.command, COMMAND_PATTERN);
  if (commands) route.commands = commands;
  if (value.description !== undefined) {
    const description = check.string(`${path}.description`, value.description);
    // BotCommand.description: 1-256 characters.
    if (description && description.length > 256) check.fail(`${path}.description`, "must be at most 256 characters");
    else if (description) route.description = description;
    if (!commands || commands.length !== 1) check.fail(`${path}.description`, "needs exactly one `command` on the same route");
  }
  if (value.startPayload !== undefined) {
    const payload = check.string(`${path}.startPayload`, value.startPayload, START_PAYLOAD_PATTERN);
    if (payload) route.startPayload = payload;
  }
  if (value.callbackPrefix !== undefined) {
    const prefix = check.string(`${path}.callbackPrefix`, value.callbackPrefix, PREFIX_PATTERN);
    if (prefix === RESERVED_CALLBACK_PREFIX) check.fail(`${path}.callbackPrefix`, `"${RESERVED_CALLBACK_PREFIX}" is reserved for hub prompts`);
    else if (prefix) route.callbackPrefix = prefix;
  }
  const chats = check.integers(`${path}.chat`, value.chat);
  if (chats) route.chats = chats;
  const groups = check.strings(`${path}.group`, value.group, NAME_PATTERN);
  if (groups) route.groups = groups;
  const threads = check.integers(`${path}.thread`, value.thread);
  if (threads) route.threads = threads;
  const updates = toList(value.update);
  if (updates) {
    const invalid = updates.filter((kind) => !(UPDATE_KINDS as readonly unknown[]).includes(kind));
    if (invalid.length > 0) check.fail(`${path}.update`, `unknown update kind(s) ${JSON.stringify(invalid)} (allowed: ${UPDATE_KINDS.join(", ")})`);
    else route.updates = updates as UpdateKind[];
  }
  const access = parseAccess(check, `${path}.access`, value.access);
  if (access) route.access = access;
  return route;
}

/** Validates a raw configuration object and resolves secrets from `env`. Throws ConfigError listing every problem. */
export function parseConfig(raw: unknown, env: Env): HubConfig {
  const check = new Checker();
  if (!isObject(raw)) throw new ConfigError(["root: must be a JSON object"]);
  check.allowedKeys("root", raw, ["$schema", "publicUrl", "transport", "bots", "apps", "groups", "alerts", "options"]);

  let publicUrl: string | undefined;
  if (raw.publicUrl !== undefined) {
    const url = check.string("publicUrl", raw.publicUrl);
    if (url && !/^https:\/\/[^/]+/.test(url)) check.fail("publicUrl", "must be an https:// URL (Telegram only calls HTTPS webhooks)");
    else if (url) publicUrl = url.replace(/\/+$/, "");
  }

  const transportOverride = env.HUB_TRANSPORT;
  if (transportOverride !== undefined && transportOverride !== "webhook" && transportOverride !== "polling") {
    check.fail("env HUB_TRANSPORT", 'must be "webhook" or "polling"');
  }
  const defaultTransport = raw.transport ?? (publicUrl ? "webhook" : "polling");
  if (defaultTransport !== "webhook" && defaultTransport !== "polling") check.fail("transport", 'must be "webhook" or "polling"');

  const options = parseOptions(check, raw.options);

  const bots = new Map<string, BotConfig>();
  const missingEnv: string[] = [];
  if (!isObject(raw.bots) || Object.keys(raw.bots).length === 0) {
    check.fail("bots", "must be an object with at least one bot");
  } else {
    for (const [name, value] of Object.entries(raw.bots)) {
      const path = `bots.${name}`;
      if (!NAME_PATTERN.test(name)) check.fail(path, `bot name must match ${NAME_PATTERN}`);
      if (!isObject(value)) {
        check.fail(path, "must be an object");
        continue;
      }
      check.allowedKeys(path, value, ["tokenEnv", "transport", "access", "roles", "routes", "topicIcon"]);
      const tokenEnv = check.string(`${path}.tokenEnv`, value.tokenEnv, /^[A-Z][A-Z0-9_]*$/);
      const token = tokenEnv ? env[tokenEnv] : undefined;
      if (tokenEnv && !token) missingEnv.push(tokenEnv);
      const transport = (transportOverride ?? value.transport ?? defaultTransport) as Transport;
      if (transport !== "webhook" && transport !== "polling") check.fail(`${path}.transport`, 'must be "webhook" or "polling"');
      if (transport === "webhook" && !publicUrl) check.fail(path, "webhook transport needs `publicUrl`");
      const roles: Record<string, number[]> = {};
      if (value.roles !== undefined) {
        if (!isObject(value.roles)) check.fail(`${path}.roles`, "must be an object of role name to user ids");
        else
          for (const [role, users] of Object.entries(value.roles)) {
            const ids = check.integers(`${path}.roles.${role}`, users);
            if (ids) roles[role] = ids;
          }
      }
      const routes: Route[] = [];
      if (value.routes !== undefined && !Array.isArray(value.routes)) check.fail(`${path}.routes`, "must be a list");
      else
        (value.routes ?? []).forEach((route: unknown, index: number) => {
          const parsed = parseRoute(check, `${path}.routes[${index}]`, route);
          if (parsed) routes.push(parsed);
        });
      const access = parseAccess(check, `${path}.access`, value.access);
      const topicIcon = value.topicIcon === undefined ? undefined : check.string(`${path}.topicIcon`, value.topicIcon, /^.{1,16}$/su);
      const bot: BotConfig = { name, tokenEnv: tokenEnv ?? "", token: token ?? "", transport, webhookSecret: "", roles, routes };
      if (access) bot.access = access;
      if (topicIcon) bot.topicIcon = topicIcon;
      bots.set(name, bot);
    }
  }

  const groups = parseGroups(check, raw.groups, bots);

  const webhookMaster = env.HUB_WEBHOOK_SECRET;
  if ([...bots.values()].some((bot) => bot.transport === "webhook")) {
    if (!webhookMaster) missingEnv.push("HUB_WEBHOOK_SECRET");
    else if (webhookMaster.length < 32) check.fail("env HUB_WEBHOOK_SECRET", "must be at least 32 characters");
    else for (const bot of bots.values()) if (bot.transport === "webhook") bot.webhookSecret = deriveWebhookSecret(webhookMaster, bot.name);
  }

  const apps = new Map<string, AppConfig>();
  if (!isObject(raw.apps) || Object.keys(raw.apps).length === 0) {
    check.fail("apps", "must be an object with at least one app");
  } else {
    for (const [name, value] of Object.entries(raw.apps)) {
      const path = `apps.${name}`;
      if (!NAME_PATTERN.test(name)) check.fail(path, `app name must match ${NAME_PATTERN}`);
      if (!isObject(value)) {
        check.fail(path, "must be an object");
        continue;
      }
      check.allowedKeys(path, value, ["keySha256", "keyEnv", "bots", "deliveryUrl", "signingSecretEnv"]);
      const keyHashes: Buffer[] = [];
      if ((value.keySha256 === undefined) === (value.keyEnv === undefined)) {
        check.fail(path, "set exactly one of `keySha256` or `keyEnv`");
      } else if (value.keySha256 !== undefined) {
        // A list lets an old and a new key work together while an app key is rotated.
        for (const hex of check.strings(`${path}.keySha256`, value.keySha256, /^[0-9a-f]{64}$/) ?? []) keyHashes.push(Buffer.from(hex, "hex"));
        if (Array.isArray(value.keySha256) && value.keySha256.length === 0) check.fail(`${path}.keySha256`, "must list at least one hash");
      } else {
        const keyEnv = check.string(`${path}.keyEnv`, value.keyEnv, /^[A-Z][A-Z0-9_]*$/);
        const key = keyEnv ? env[keyEnv] : undefined;
        if (keyEnv && !key) missingEnv.push(keyEnv);
        if (key) keyHashes.push(Buffer.from(sha256Hex(key), "hex"));
      }
      const appBots = check.strings(`${path}.bots`, value.bots, NAME_PATTERN) ?? [];
      if (value.bots === undefined) check.fail(`${path}.bots`, "is required");
      for (const bot of appBots) if (!bots.has(bot)) check.fail(`${path}.bots`, `unknown bot "${bot}"`);
      const app: AppConfig = { name, keyHashes, bots: appBots };
      if (value.deliveryUrl !== undefined) {
        const url = check.string(`${path}.deliveryUrl`, value.deliveryUrl);
        if (url && !/^https?:\/\//.test(url)) check.fail(`${path}.deliveryUrl`, "must be an http(s) URL");
        else if (url) app.deliveryUrl = url;
        const secretEnv = check.string(`${path}.signingSecretEnv`, value.signingSecretEnv, /^[A-Z][A-Z0-9_]*$/);
        const secret = secretEnv ? env[secretEnv] : undefined;
        if (secretEnv && !secret) missingEnv.push(secretEnv);
        else if (secret && secret.length < 32) check.fail(`env ${secretEnv}`, "signing secret must be at least 32 characters");
        else if (secret) app.signingSecret = secret;
      } else if (value.signingSecretEnv !== undefined) {
        check.fail(`${path}.signingSecretEnv`, "is only used together with `deliveryUrl`");
      }
      apps.set(name, app);
    }
  }

  // Cross-references: every routed app exists, may use the bot and can receive events.
  for (const bot of bots.values()) {
    const prefixes = new Set<string>();
    bot.routes.forEach((route, index) => {
      const path = `bots.${bot.name}.routes[${index}]`;
      for (const appName of route.apps) {
        const app = apps.get(appName);
        if (!app) check.fail(`${path}.app`, `unknown app "${appName}"`);
        else {
          if (!app.bots.includes(bot.name)) check.fail(`${path}.app`, `app "${appName}" does not list bot "${bot.name}" in its \`bots\``);
          if (!app.deliveryUrl) check.fail(`${path}.app`, `app "${appName}" receives events but has no \`deliveryUrl\``);
        }
      }
      if (route.callbackPrefix) {
        if (prefixes.has(route.callbackPrefix)) check.fail(`${path}.callbackPrefix`, `"${route.callbackPrefix}" is already routed`);
        prefixes.add(route.callbackPrefix);
      }
      for (const role of route.access?.roles ?? []) if (!bot.roles[role]) check.fail(`${path}.access.roles`, `unknown role "${role}"`);
      for (const group of route.groups ?? []) if (!groups.has(group)) check.fail(`${path}.group`, `unknown group "${group}"`);
    });
    for (const role of bot.access?.roles ?? []) if (!bot.roles[role]) check.fail(`bots.${bot.name}.access.roles`, `unknown role "${role}"`);
    const published = bot.routes.filter((route) => route.description).length;
    // setMyCommands accepts at most 100 commands.
    if (published > 100) check.fail(`bots.${bot.name}.routes`, "at most 100 commands can have a description");
  }

  let alerts: HubConfig["alerts"];
  if (raw.alerts !== undefined) {
    if (!isObject(raw.alerts)) check.fail("alerts", "must be an object");
    else {
      check.allowedKeys("alerts", raw.alerts, ["bot", "chatId", "threadId"]);
      const bot = check.string("alerts.bot", raw.alerts.bot);
      if (bot && !bots.has(bot)) check.fail("alerts.bot", `unknown bot "${bot}"`);
      const chatId = raw.alerts.chatId;
      if (!Number.isSafeInteger(chatId)) check.fail("alerts.chatId", "must be an integer chat id");
      const threadId = raw.alerts.threadId;
      if (threadId !== undefined && !Number.isSafeInteger(threadId)) check.fail("alerts.threadId", "must be an integer");
      if (bot && Number.isSafeInteger(chatId)) {
        alerts = { bot, chatId: chatId as number };
        if (threadId !== undefined) alerts.threadId = threadId as number;
      }
    }
  }

  if (missingEnv.length > 0) check.fail("environment", `missing variable(s): ${[...new Set(missingEnv)].join(", ")}`);
  if (env.HUB_ADMIN_KEY !== undefined && env.HUB_ADMIN_KEY.length < 32) check.fail("env HUB_ADMIN_KEY", "must be at least 32 characters");
  if (check.problems.length > 0) throw new ConfigError(check.problems);

  const config: HubConfig = { bots, apps, groups, options };
  if (publicUrl) config.publicUrl = publicUrl;
  if (alerts) config.alerts = alerts;
  if (env.HUB_ADMIN_KEY) config.adminKey = env.HUB_ADMIN_KEY;
  return config;
}

function parseGroups(check: Checker, value: unknown, bots: Map<string, BotConfig>): Map<string, GroupConfig> {
  const groups = new Map<string, GroupConfig>();
  if (value === undefined) return groups;
  if (!isObject(value)) {
    check.fail("groups", "must be an object of group key to group");
    return groups;
  }
  const groupOfChat = new Map<number, string>();
  for (const [key, item] of Object.entries(value)) {
    const path = `groups.${key}`;
    if (!NAME_PATTERN.test(key)) check.fail(path, `group key must match ${NAME_PATTERN}`);
    if (!isObject(item)) {
      check.fail(path, "must be an object");
      continue;
    }
    check.allowedKeys(path, item, ["chatId", "title", "bots", "threads"]);
    const group: GroupConfig = { key, bots: check.strings(`${path}.bots`, item.bots, NAME_PATTERN) ?? [] };
    for (const bot of group.bots) if (!bots.has(bot)) check.fail(`${path}.bots`, `unknown bot "${bot}"`);
    if (item.threads !== undefined) {
      if (!isObject(item.threads)) check.fail(`${path}.threads`, "must be an object of bot name to forum topic id");
      else {
        const threads = new Map<string, number>();
        for (const [bot, threadId] of Object.entries(item.threads)) {
          if (!group.bots.includes(bot)) check.fail(`${path}.threads.${bot}`, `bot "${bot}" is not in ${path}.bots`);
          else if (!Number.isSafeInteger(threadId) || (threadId as number) <= 0) check.fail(`${path}.threads.${bot}`, "must be a positive integer (the topic's message_thread_id)");
          else threads.set(bot, threadId as number);
        }
        group.threads = threads;
      }
    }
    if (item.chatId !== undefined) {
      const chatId = item.chatId;
      // Private chats have the user's positive id; groups, supergroups and channels have negative ids.
      if (!Number.isSafeInteger(chatId) || (chatId as number) >= 0) check.fail(`${path}.chatId`, "must be a negative integer (the id of a group, supergroup or channel)");
      else if (groupOfChat.has(chatId as number)) check.fail(`${path}.chatId`, `chat ${String(chatId)} is already the chat of group "${groupOfChat.get(chatId as number)}"`);
      else {
        group.chatId = chatId as number;
        groupOfChat.set(group.chatId, key);
      }
    }
    if (item.title !== undefined) {
      const title = check.string(`${path}.title`, item.title);
      if (title) group.title = title;
    }
    groups.set(key, group);
  }
  return groups;
}

function parseOptions(check: Checker, value: unknown): HubOptions {
  const options: HubOptions = { ...DEFAULT_OPTIONS, rateLimits: { ...DEFAULT_OPTIONS.rateLimits }, extraMethods: [] };
  if (value === undefined) return options;
  if (!isObject(value)) {
    check.fail("options", "must be an object");
    return options;
  }
  const numericKeys = [
    "maxDeliveryAttempts",
    "retryBaseMs",
    "retryMaxMs",
    "deliveryTimeoutMs",
    "promptTtlSeconds",
    "maxPromptTtlSeconds",
    "maxDownloadBytes",
    "retentionDays",
  ] as const;
  check.allowedKeys("options", value, [...numericKeys, "extraMethods", "rateLimits"]);
  for (const key of numericKeys) options[key] = check.positive(`options.${key}`, value[key], options[key]);
  if (value.extraMethods !== undefined) {
    const methods = check.strings("options.extraMethods", value.extraMethods, METHOD_PATTERN) ?? [];
    for (const method of methods) {
      if (HUB_OWNED_METHODS.has(method.toLowerCase())) check.fail("options.extraMethods", `"${method}" is reserved to the hub`);
      else options.extraMethods.push(method);
    }
  }
  if (value.rateLimits !== undefined) {
    if (!isObject(value.rateLimits)) check.fail("options.rateLimits", "must be an object");
    else {
      const limits = value.rateLimits;
      const keys = ["perChatPerSecond", "perGroupPerMinute", "globalPerSecond", "maxWaitMs"] as const;
      check.allowedKeys("options.rateLimits", limits, [...keys]);
      for (const key of keys) options.rateLimits[key] = check.positive(`options.rateLimits.${key}`, limits[key], options.rateLimits[key]);
    }
  }
  return options;
}

export function loadConfig(path: string, env: Env): HubConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError([`cannot read ${path}: ${(error as Error).message}`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError([`${path} is not valid JSON: ${(error as Error).message}`]);
  }
  return parseConfig(raw, env);
}

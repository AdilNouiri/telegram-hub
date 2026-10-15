import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { ConfigError, loadConfig } from "@telegram-hub/gateway";
import { createTelegramHub } from "@adilnouiri/telegram-hub-sdk";

export const USAGE = `tg-hub <command> [arguments]

Keys and secrets
  new-key                      generate an app key and print it with its keySha256
  hash-key                     read an app key on stdin and print its keySha256
  new-secret                   generate a random secret (signing secret, admin key, HUB_WEBHOOK_SECRET)

Configuration
  check-config [path]          validate a config file (default: $HUB_CONFIG or hub.config.json)
       --skip-env              do not require the environment variables the config names

Admin (needs HUB_URL and HUB_ADMIN_KEY)
  bots                         getMe and getWebhookInfo for every bot
  webhook set <bot>            register the webhook of a bot
  webhook delete <bot>         remove the webhook of a bot
  commands sync <bot>          publish the bot's commands (setMyCommands)
  queue [--status dead] [--app name]   list jobs (default: dead letters)
  replay [--id N] [--app name]         put dead jobs back in the queue
  metrics                      counters, queue depth, last errors
  groups                       declared groups, and the groups and channels each bot is in, then the
                               threads settings that keep the topics the hub created in the configuration
  groups add-link <bot> <group> [--admin rights]
                               print a single-use link that adds the bot to a group and links it to <group>;
                               rights joined with +, e.g. delete_messages+pin_messages
  groups add-topic <bot> <group> [--name name]
                               create the bot's forum topic in the group's chat, for a bot already in it;
                               named after the bot unless --name is given
  groups leave <bot> <group>   make the bot leave the group's chat

App (needs HUB_URL and HUB_APP_KEY)
  send <bot> <chatId> <text>   send a test message`;

export interface Io {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  readStdin: () => Promise<string>;
  fetch?: typeof fetch;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function localTime(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).format(new Date(iso));
}

export function newAppKey(): string {
  return `thk_${randomBytes(32).toString("base64url")}`;
}

function required(env: Io["env"], name: string): string {
  const value = env[name];
  if (!value) throw new UsageError(`environment variable ${name} is required for this command`);
  return value;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

/** Fills every variable the config names (`*Env` keys, HUB_WEBHOOK_SECRET) with a placeholder, to check structure only. */
function withPlaceholders(path: string, env: Io["env"]): Io["env"] {
  const names = new Set(["HUB_WEBHOOK_SECRET"]);
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        if (key.endsWith("Env") && typeof item === "string") names.add(item);
        else collect(item);
      }
    }
  };
  try {
    collect(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    // loadConfig reports unreadable or invalid files itself.
  }
  const filled = { ...env };
  for (const name of names) filled[name] ??= `placeholder-${"x".repeat(40)}`;
  return filled;
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

interface GroupStatus {
  key: string;
  bots: { bot: string; expected: boolean; thread?: number | null; threadSource?: string | null }[];
}

/**
 * The `groups.<key>` settings that keep, in the configuration, the topics the hub created and holds only in its
 * database. A bot needs to be in `bots` for its `threads` entry to be accepted.
 */
function storedTopicSettings(groups: GroupStatus[]): string[] {
  const lines: string[] = [];
  for (const group of groups) {
    const withThread = group.bots.filter((bot) => typeof bot.thread === "number");
    if (!withThread.some((bot) => bot.threadSource === "stored")) continue;
    const threads = JSON.stringify(Object.fromEntries(withThread.map((bot) => [bot.bot, bot.thread])));
    const bots = group.bots.filter((bot) => bot.expected || typeof bot.thread === "number").map((bot) => bot.bot);
    const missing = withThread.some((bot) => !bot.expected);
    lines.push(`groups.${group.key}: topics kept only in the hub's database; to keep them in the configuration, set in groups.${group.key}:`);
    lines.push(`  ${missing ? `"bots": ${JSON.stringify(bots)}, ` : ""}"threads": ${threads}`);
  }
  return lines;
}

async function admin(io: Io, method: string, path: string, body?: unknown): Promise<unknown> {
  const base = required(io.env, "HUB_URL").replace(/\/+$/, "");
  const key = required(io.env, "HUB_ADMIN_KEY");
  const response = await (io.fetch ?? fetch)(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await response.json()) as { ok: boolean; result?: unknown; description?: string };
  if (!data.ok) throw new Error(`hub answered ${response.status}: ${data.description ?? "error"}`);
  return data.result;
}

/** Runs one CLI command; returns the process exit code. */
export async function run(args: string[], io: Io): Promise<number> {
  const [command, ...rest] = args;
  const print = (value: unknown) => io.out(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  switch (command) {
    case "new-key": {
      const key = newAppKey();
      print(`app key (give it to the app, store it as a secret):\n  ${key}\nkeySha256 (put it in the hub config):\n  ${sha256Hex(key)}`);
      return 0;
    }
    case "hash-key": {
      const key = (await io.readStdin()).trim();
      if (!key) throw new UsageError("no key on stdin");
      print(sha256Hex(key));
      return 0;
    }
    case "new-secret":
      print(randomBytes(32).toString("base64url"));
      return 0;
    case "check-config": {
      const path = rest.find((arg) => !arg.startsWith("--")) ?? io.env.HUB_CONFIG ?? "hub.config.json";
      const env = rest.includes("--skip-env") ? withPlaceholders(path, io.env) : io.env;
      try {
        const config = loadConfig(path, env);
        print(`${path}: OK`);
        for (const bot of config.bots.values()) {
          print(`  bot ${bot.name}: ${bot.transport}, ${bot.routes.length} route(s), token from $${bot.tokenEnv}`);
        }
        for (const app of config.apps.values()) {
          print(`  app ${app.name}: bots [${app.bots.join(", ")}], ${app.deliveryUrl ? `events to ${app.deliveryUrl}` : "send-only"}`);
        }
        for (const group of config.groups.values()) {
          const threads = [...(group.threads ?? [])].map(([bot, thread]) => `${bot} in topic ${thread}`);
          print(`  group ${group.key}: ${group.chatId === undefined ? "chat id not set" : `chat ${group.chatId}`}, bots [${group.bots.join(", ")}]${threads.length > 0 ? `, ${threads.join(", ")}` : ""}`);
        }
        return 0;
      } catch (error) {
        if (error instanceof ConfigError) {
          print(error.message);
          return 1;
        }
        throw error;
      }
    }
    case "bots":
      print(await admin(io, "GET", "/admin/bots"));
      return 0;
    case "webhook": {
      const [action, bot] = rest;
      if (!bot || (action !== "set" && action !== "delete")) throw new UsageError("usage: tg-hub webhook set|delete <bot>");
      print(await admin(io, action === "set" ? "POST" : "DELETE", `/admin/bots/${encodeURIComponent(bot)}/webhook`));
      return 0;
    }
    case "commands": {
      const [action, bot] = rest;
      if (action !== "sync" || !bot) throw new UsageError("usage: tg-hub commands sync <bot>");
      print(await admin(io, "POST", `/admin/bots/${encodeURIComponent(bot)}/commands`));
      return 0;
    }
    case "queue": {
      const query = new URLSearchParams({ status: flag(rest, "--status") ?? "dead" });
      const app = flag(rest, "--app");
      if (app) query.set("app", app);
      print(await admin(io, "GET", `/admin/jobs?${query}`));
      return 0;
    }
    case "replay": {
      const id = flag(rest, "--id");
      const app = flag(rest, "--app");
      print(await admin(io, "POST", "/admin/jobs/replay", { ...(id ? { id: Number(id) } : {}), ...(app ? { app } : {}) }));
      return 0;
    }
    case "metrics":
      print(await admin(io, "GET", "/admin/metrics"));
      return 0;
    case "groups": {
      const [action, bot, group] = rest;
      if (action === undefined) {
        const status = (await admin(io, "GET", "/admin/groups")) as { groups: GroupStatus[] };
        print(status);
        const settings = storedTopicSettings(status.groups);
        if (settings.length > 0) print(settings.join("\n"));
        return 0;
      }
      if ((action !== "add-link" && action !== "add-topic" && action !== "leave") || !bot || !group) {
        throw new UsageError("usage: tg-hub groups [add-link <bot> <group> [--admin <rights>] | add-topic <bot> <group> [--name <name>] | leave <bot> <group>]");
      }
      const path = `/admin/bots/${encodeURIComponent(bot)}/groups/${encodeURIComponent(group)}`;
      if (action === "leave") {
        print(await admin(io, "POST", `${path}/leave`));
        return 0;
      }
      if (action === "add-topic") {
        const name = flag(rest, "--name");
        const topic = (await admin(io, "POST", `${path}/topic`, name === undefined ? {} : { name })) as { chatId: number; thread: number };
        print(
          `Created topic ${topic.thread} for ${bot} in group ${group} (chat ${topic.chatId}). The hub keeps it in its database; ` +
            `to keep it in the configuration, add it to groups.${group}.threads (tg-hub groups prints the whole setting):\n  ${JSON.stringify(bot)}: ${topic.thread}`,
        );
        return 0;
      }
      const rights = flag(rest, "--admin");
      const link = (await admin(io, "POST", `${path}/link`, rights ? { admin: rights.split("+").filter(Boolean) } : {})) as { url: string; expiresAt: string };
      print(`Open this link in Telegram and pick the group (it works once, until ${localTime(link.expiresAt)}):\n  ${link.url}`);
      return 0;
    }
    case "send": {
      const [bot, chatId, ...words] = rest;
      if (!bot || !chatId || words.length === 0) throw new UsageError("usage: tg-hub send <bot> <chatId> <text>");
      const hub = createTelegramHub({ url: required(io.env, "HUB_URL"), appKey: required(io.env, "HUB_APP_KEY"), bot, ...(io.fetch ? { fetch: io.fetch } : {}) });
      const message = await hub.send({ chatId: /^-?\d+$/.test(chatId) ? Number(chatId) : chatId, text: words.join(" ") });
      print(`sent message ${message.message_id}`);
      return 0;
    }
    case undefined:
    case "help":
    case "--help":
      print(USAGE);
      return 0;
    default:
      throw new UsageError(`unknown command "${command}"\n\n${USAGE}`);
  }
}

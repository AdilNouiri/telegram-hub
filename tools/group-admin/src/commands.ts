import { deleteSession, readSession, writeSession } from "./session.ts";

const USAGE = `tg-group-admin <command> [arguments]

Uses your own Telegram account (MTProto), on this machine only. Needs TELEGRAM_API_ID and
TELEGRAM_API_HASH from https://my.telegram.org. Groups are supergroups, given by the chat id
the hub uses (it starts with -100).

  login                        log in once; the session is stored in a file only you can read
  logout                       end the session on Telegram and delete the file
  create <key> <title> [--topics] [--bot @username]... [--admin rights]
                               create a supergroup (a forum with --topics) and add the bots
  delete <chat id> [--yes]     delete a group you created, for every member
  add-bot <chat id> @username [--admin rights] [--key group]
                               add a bot, as an administrator with --admin
  remove-bot <chat id> @username
                               remove a bot from a group
  move-bot @username <from chat id> <to chat id> [--admin rights] [--key group]
                               add a bot to a group, then remove it from another

Rights are joined with +, e.g. delete_messages+pin_messages; the names are the ones
tg-hub groups add-link accepts. --key only names the group in the printed configuration.`;

/** The startgroup `admin` names, as tg-hub groups add-link takes them, and the chatAdminRights flag each one sets. */
export const ADMIN_RIGHTS = {
  change_info: "change_info",
  post_messages: "post_messages",
  edit_messages: "edit_messages",
  delete_messages: "delete_messages",
  restrict_members: "ban_users",
  invite_users: "invite_users",
  pin_messages: "pin_messages",
  manage_topics: "manage_topics",
  promote_members: "add_admins",
  manage_video_chats: "manage_call",
  anonymous: "anonymous",
  manage_chat: "other",
  post_stories: "post_stories",
  edit_stories: "edit_stories",
  delete_stories: "delete_stories",
  manage_direct_messages: "manage_direct_messages",
  manage_tags: "manage_ranks",
} as const;

export type AdminRight = keyof typeof ADMIN_RIGHTS;
export type AdminRightsFlag = (typeof ADMIN_RIGHTS)[AdminRight];

export type MemberStatus = "creator" | "admin" | "member" | "banned" | "left";

export interface GroupInfo {
  title: string;
  creator: boolean;
  forum: boolean;
}

/** The user's Telegram account; each method is one MTProto call. Chat ids are in the Bot API form (-100…). */
export interface Account {
  /** channels.createChannel with megagroup, and forum for topics; returns the new chat id. */
  createSupergroup(title: string, forum: boolean): Promise<number>;
  /** channels.getChannels */
  getGroup(chatId: number): Promise<GroupInfo>;
  /** channels.deleteChannel */
  deleteGroup(chatId: number): Promise<void>;
  /** contacts.resolveUsername */
  getUser(username: string): Promise<{ bot: boolean }>;
  /** channels.getParticipant; "left" when the user is not in the group. */
  getMemberStatus(chatId: number, username: string): Promise<MemberStatus>;
  /** channels.inviteToChannel */
  invite(chatId: number, username: string): Promise<void>;
  /** channels.editAdmin; no flag at all removes the administrator rights. */
  setAdminRights(chatId: number, username: string, flags: AdminRightsFlag[]): Promise<void>;
  /** channels.editBanned with view_messages set or cleared. */
  setBanned(chatId: number, username: string, banned: boolean): Promise<void>;
  /** auth.logOut */
  logOut(): Promise<void>;
  close(): Promise<void>;
}

export interface Telegram {
  /** Interactive login; returns the session to store and a description of the account. */
  login(): Promise<{ session: string; user: string }>;
  /** Connects with a stored session; undefined when Telegram no longer accepts it. */
  open(session: string): Promise<Account | undefined>;
}

export interface ApiCredentials {
  apiId: number;
  apiHash: string;
}

export interface Deps {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  ask: (question: string) => Promise<string>;
  sessionFile: string;
  /** Loads the MTProto client; only commands that talk to Telegram call it. */
  telegram: (credentials: ApiCredentials) => Promise<Telegram>;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

const GROUP_KEY = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// The Bot API writes a supergroup as -(10^12 + its channel id); a basic group is just -(its id).
const SUPERGROUP_ID_LIMIT = -1_000_000_000_000;

function apiCredentials(env: Deps["env"]): ApiCredentials {
  const id = env.TELEGRAM_API_ID;
  const hash = env.TELEGRAM_API_HASH;
  if (!id || !hash) throw new UsageError("TELEGRAM_API_ID and TELEGRAM_API_HASH are required: create them at https://my.telegram.org (API development tools)");
  if (!/^\d{1,12}$/.test(id)) throw new UsageError("TELEGRAM_API_ID must be the number my.telegram.org shows");
  return { apiId: Number(id), apiHash: hash };
}

function chatIdArg(value: string | undefined): number {
  const id = Number(value);
  if (value === undefined || !/^-\d+$/.test(value) || !Number.isSafeInteger(id) || id >= SUPERGROUP_ID_LIMIT) {
    throw new UsageError(`"${value ?? ""}" is not a supergroup chat id: give the id the hub uses, which starts with -100 (basic groups are not supported)`);
  }
  return id;
}

function usernameArg(value: string | undefined): string {
  const name = value?.replace(/^@/, "");
  if (!name || !/^[A-Za-z0-9_]+$/.test(name)) throw new UsageError(`"${value ?? ""}" is not a Telegram username`);
  return `@${name}`;
}

function adminFlags(rights: string | undefined): AdminRightsFlag[] | undefined {
  if (rights === undefined) return undefined;
  const names = rights.split("+").filter(Boolean);
  const unknown = names.filter((name) => !Object.hasOwn(ADMIN_RIGHTS, name));
  if (names.length === 0 || unknown.length > 0) {
    throw new UsageError(`unknown administrator right(s) ${unknown.join(", ") || "(none given)"}; allowed: ${Object.keys(ADMIN_RIGHTS).join(", ")}`);
  }
  return [...new Set(names.map((name) => ADMIN_RIGHTS[name as AdminRight]))];
}

interface Parsed {
  positional: string[];
  options: Map<string, string[]>;
  switches: Set<string>;
}

function parseArgs(args: string[], valued: string[], switches: string[]): Parsed {
  const parsed: Parsed = { positional: [], options: new Map(), switches: new Set() };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (switches.includes(arg)) parsed.switches.add(arg);
    else if (valued.includes(arg)) {
      const value = args[++index];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      parsed.options.set(arg, [...(parsed.options.get(arg) ?? []), value]);
    } else if (arg.startsWith("--")) throw new UsageError(`unknown option ${arg}\n\n${USAGE}`);
    else parsed.positional.push(arg);
  }
  return parsed;
}

function describeRole(flags: AdminRightsFlag[] | undefined, rights: string | undefined): string {
  return flags ? `an administrator (${rights!.split("+").filter(Boolean).join(", ")})` : "a member";
}

function configLines(chatId: number, title: string, key: string | undefined): string[] {
  return [
    "",
    'Hub configuration, in "groups" (list the hub names of the bots expected there in "bots"):',
    `  ${JSON.stringify(key ?? "<group key>")}: { "chatId": ${chatId}, "title": ${JSON.stringify(title)} }`,
    `A bot that has "access.chats" in the hub configuration also needs ${chatId} in that list.`,
  ];
}

async function requireBot(account: Account, username: string): Promise<void> {
  if (!(await account.getUser(username)).bot) throw new UsageError(`${username} is not a bot; this tool only adds and removes bots`);
}

async function addBot(account: Account, chatId: number, username: string, flags: AdminRightsFlag[] | undefined): Promise<void> {
  const status = await account.getMemberStatus(chatId, username);
  if (status === "banned") await account.setBanned(chatId, username, false);
  if (status !== "member" && status !== "admin" && status !== "creator") await account.invite(chatId, username);
  if (flags) await account.setAdminRights(chatId, username, flags);
}

/** Removes without leaving a ban, so the bot can be added again later. */
async function removeBot(account: Account, chatId: number, username: string, status: MemberStatus): Promise<void> {
  if (status === "admin") await account.setAdminRights(chatId, username, []);
  await account.setBanned(chatId, username, true);
  await account.setBanned(chatId, username, false);
}

async function withAccount(deps: Deps, action: (account: Account) => Promise<number>): Promise<number> {
  const credentials = apiCredentials(deps.env);
  const session = readSession(deps.sessionFile);
  if (!session) throw new UsageError("not logged in: run tg-group-admin login first");
  const account = await (await deps.telegram(credentials)).open(session);
  if (!account) throw new UsageError("Telegram no longer accepts the stored session: run tg-group-admin login again");
  try {
    return await action(account);
  } finally {
    await account.close();
  }
}

/** Runs one command; returns the process exit code. */
export async function run(args: string[], deps: Deps): Promise<number> {
  const [command, ...rest] = args;
  const out = deps.out;
  switch (command) {
    case "login": {
      const telegram = await deps.telegram(apiCredentials(deps.env));
      const { session, user } = await telegram.login();
      writeSession(deps.sessionFile, session);
      out(`Logged in as ${user}. The session is stored in ${deps.sessionFile}, readable by you only.`);
      out("It gives full access to your Telegram account: never copy it elsewhere. tg-group-admin logout ends it.");
      return 0;
    }
    case "logout": {
      const session = readSession(deps.sessionFile);
      if (!session) {
        out("Not logged in.");
        return 0;
      }
      const account = await (await deps.telegram(apiCredentials(deps.env))).open(session);
      if (account) {
        try {
          await account.logOut();
        } finally {
          await account.close();
        }
      }
      deleteSession(deps.sessionFile);
      out(`Logged out; ${deps.sessionFile} is deleted.`);
      return 0;
    }
    case "create": {
      const parsed = parseArgs(rest, ["--bot", "--admin"], ["--topics"]);
      const [key, title, extra] = parsed.positional;
      if (!key || !title || extra !== undefined) throw new UsageError('usage: tg-group-admin create <key> "<title>" [--topics] [--bot @username]... [--admin rights]');
      if (!GROUP_KEY.test(key)) throw new UsageError(`group key must match ${GROUP_KEY}, like the hub's group keys`);
      const bots = (parsed.options.get("--bot") ?? []).map(usernameArg);
      const rights = parsed.options.get("--admin")?.at(-1);
      const flags = adminFlags(rights);
      if (flags && bots.length === 0) throw new UsageError("--admin applies to the bots given with --bot");
      const topics = parsed.switches.has("--topics");
      return withAccount(deps, async (account) => {
        for (const bot of bots) await requireBot(account, bot);
        const chatId = await account.createSupergroup(title, topics);
        out(`Created the supergroup ${JSON.stringify(title)}${topics ? " with topics" : ""}: chat id ${chatId}.`);
        for (const bot of bots) {
          await addBot(account, chatId, bot, flags);
          out(`Added ${bot} as ${describeRole(flags, rights)}.`);
        }
        configLines(chatId, title, key).forEach((line) => out(line));
        return 0;
      });
    }
    case "delete": {
      const parsed = parseArgs(rest, [], ["--yes"]);
      if (parsed.positional.length !== 1) throw new UsageError("usage: tg-group-admin delete <chat id> [--yes]");
      const chatId = chatIdArg(parsed.positional[0]);
      return withAccount(deps, async (account) => {
        const group = await account.getGroup(chatId);
        if (!group.creator) throw new UsageError(`only the creator of ${JSON.stringify(group.title)} can delete it, and you are not its creator`);
        if (!parsed.switches.has("--yes")) {
          const answer = await deps.ask(`This deletes ${JSON.stringify(group.title)} (${chatId}) and its messages for every member. Type its title to confirm: `);
          if (answer.trim() !== group.title) {
            out("The title does not match; nothing was deleted.");
            return 1;
          }
        }
        await account.deleteGroup(chatId);
        out(`Deleted ${JSON.stringify(group.title)} (${chatId}). Remove its entry from "groups" in the hub configuration, and ${chatId} from any "access.chats".`);
        return 0;
      });
    }
    case "add-bot": {
      const parsed = parseArgs(rest, ["--admin", "--key"], []);
      if (parsed.positional.length !== 2) throw new UsageError("usage: tg-group-admin add-bot <chat id> @username [--admin rights] [--key group]");
      const chatId = chatIdArg(parsed.positional[0]);
      const bot = usernameArg(parsed.positional[1]);
      const rights = parsed.options.get("--admin")?.at(-1);
      const flags = adminFlags(rights);
      return withAccount(deps, async (account) => {
        await requireBot(account, bot);
        const group = await account.getGroup(chatId);
        await addBot(account, chatId, bot, flags);
        out(`Added ${bot} to ${JSON.stringify(group.title)} (chat id ${chatId}) as ${describeRole(flags, rights)}.`);
        configLines(chatId, group.title, parsed.options.get("--key")?.at(-1)).forEach((line) => out(line));
        return 0;
      });
    }
    case "remove-bot": {
      const parsed = parseArgs(rest, [], []);
      if (parsed.positional.length !== 2) throw new UsageError("usage: tg-group-admin remove-bot <chat id> @username");
      const chatId = chatIdArg(parsed.positional[0]);
      const bot = usernameArg(parsed.positional[1]);
      return withAccount(deps, async (account) => {
        const group = await account.getGroup(chatId);
        const status = await account.getMemberStatus(chatId, bot);
        if (status === "left" || status === "banned") {
          out(`${bot} is not in ${JSON.stringify(group.title)}; nothing to do.`);
          return 0;
        }
        if (status === "creator") throw new UsageError(`${bot} created ${JSON.stringify(group.title)} and cannot be removed`);
        await removeBot(account, chatId, bot, status);
        out(`Removed ${bot} from ${JSON.stringify(group.title)} (chat id ${chatId}). Remove it from that group's "bots" in the hub configuration.`);
        return 0;
      });
    }
    case "move-bot": {
      const parsed = parseArgs(rest, ["--admin", "--key"], []);
      if (parsed.positional.length !== 3) throw new UsageError("usage: tg-group-admin move-bot @username <from chat id> <to chat id> [--admin rights] [--key group]");
      const bot = usernameArg(parsed.positional[0]);
      const from = chatIdArg(parsed.positional[1]);
      const to = chatIdArg(parsed.positional[2]);
      if (from === to) throw new UsageError("the two groups are the same");
      const rights = parsed.options.get("--admin")?.at(-1);
      const flags = adminFlags(rights);
      return withAccount(deps, async (account) => {
        await requireBot(account, bot);
        const source = await account.getGroup(from);
        const target = await account.getGroup(to);
        const status = await account.getMemberStatus(from, bot);
        if (status !== "member" && status !== "admin") throw new UsageError(`${bot} is not in ${JSON.stringify(source.title)}: use add-bot`);
        await addBot(account, to, bot, flags);
        out(`Added ${bot} to ${JSON.stringify(target.title)} (chat id ${to}) as ${describeRole(flags, rights)}.`);
        try {
          await removeBot(account, from, bot, status);
        } catch (error) {
          out(`${bot} is now in both groups: removing it from ${JSON.stringify(source.title)} failed (${(error as Error).message}).`);
          out(`Retry with: tg-group-admin remove-bot ${from} ${bot}`);
          return 1;
        }
        out(`Removed ${bot} from ${JSON.stringify(source.title)} (chat id ${from}).`);
        configLines(to, target.title, parsed.options.get("--key")?.at(-1)).forEach((line) => out(line));
        out(`Remove ${bot}'s hub name from the "bots" of the group with chat id ${from}, and ${from} from its "access.chats" if it has one.`);
        return 0;
      });
    }
    case undefined:
    case "help":
    case "--help":
      out(USAGE);
      return 0;
    default:
      throw new UsageError(`unknown command "${command}"\n\n${USAGE}`);
  }
}

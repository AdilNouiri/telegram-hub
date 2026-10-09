import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { parseConfig, sha256Hex } from "../../../packages/gateway/src/config.ts";
import { STARTGROUP_ADMIN_RIGHTS } from "../../../packages/gateway/src/groups.ts";
import { ADMIN_RIGHTS, run, UsageError, type Account, type AdminRightsFlag, type GroupInfo, type MemberStatus } from "../src/commands.ts";
import { defaultSessionFile } from "../src/session.ts";

const SESSION = "fake-session-string-0000";
const FROM = -1001234567890;
const TO = -1009876543210;
const CREATED = -1001111111111;
const ENV = { TELEGRAM_API_ID: "12345", TELEGRAM_API_HASH: "fake-api-hash-0000" };

class FakeAccount implements Account {
  calls: string[] = [];
  users = new Map([["@client_bot", true], ["@venture_ops_bot", true], ["@a_person", false]]);
  groups = new Map<number, GroupInfo>([
    [FROM, { title: "Venture", creator: true, forum: false }],
    [TO, { title: "Client", creator: false, forum: true }],
  ]);
  statuses = new Map<string, MemberStatus>();
  failing = new Set<string>();

  private record(call: string): void {
    this.calls.push(call);
    const method = call.split(" ")[0]!;
    if (this.failing.has(method)) throw new Error(`${method} refused`);
  }
  async createSupergroup(title: string, forum: boolean) {
    this.record(`createSupergroup ${title} ${forum}`);
    this.groups.set(CREATED, { title, creator: true, forum });
    return CREATED;
  }
  async getGroup(chatId: number) {
    this.record(`getGroup ${chatId}`);
    return this.groups.get(chatId)!;
  }
  async deleteGroup(chatId: number) {
    this.record(`deleteGroup ${chatId}`);
  }
  async getUser(username: string) {
    this.record(`getUser ${username}`);
    return { bot: this.users.get(username) ?? false };
  }
  async getMemberStatus(chatId: number, username: string) {
    this.record(`getMemberStatus ${chatId} ${username}`);
    return this.statuses.get(`${chatId} ${username}`) ?? "left";
  }
  async invite(chatId: number, username: string) {
    this.record(`invite ${chatId} ${username}`);
  }
  async setAdminRights(chatId: number, username: string, flags: AdminRightsFlag[]) {
    this.record(`setAdminRights ${chatId} ${username} [${flags.join(",")}]`);
  }
  async setBanned(chatId: number, username: string, banned: boolean) {
    this.record(`setBanned ${chatId} ${username} ${banned}`);
  }
  async logOut() {
    this.record("logOut");
  }
  async close() {
    this.calls.push("close");
  }
}

function setup(options: { env?: Record<string, string>; answers?: string[] } = {}) {
  const account = new FakeAccount();
  const lines: string[] = [];
  const asked: string[] = [];
  const answers = [...(options.answers ?? [])];
  const sessionFile = join(mkdtempSync(join(tmpdir(), "group-admin-")), "config", "telegram-hub", "group-admin.session");
  const deps = {
    env: options.env ?? ENV,
    out: (line: string) => lines.push(line),
    ask: async (question: string) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
    sessionFile,
    telegram: async () => ({
      login: async () => ({ session: SESSION, user: "Alice Smith (@alice_example)" }),
      open: async (session: string) => (session === SESSION ? account : undefined),
    }),
  };
  return { account, lines, asked, deps, sessionFile, output: () => lines.join("\n") };
}

async function loggedIn(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options);
  assert.equal(await run(["login"], { ...context.deps, out: () => undefined }), 0);
  return context;
}

describe("tg-group-admin session", () => {
  it("login stores the session in a file only the user can read, and never prints it", async () => {
    const context = setup();
    assert.equal(await run(["login"], context.deps), 0);
    assert.equal(readFileSync(context.sessionFile, "utf8"), SESSION);
    assert.equal(statSync(context.sessionFile).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(context.sessionFile)).mode & 0o777, 0o700);
    assert.match(context.output(), /Logged in as Alice Smith \(@alice_example\)/);
    assert.ok(!context.output().includes(SESSION));

    chmodSync(context.sessionFile, 0o644);
    assert.equal(await run(["login"], context.deps), 0);
    assert.equal(statSync(context.sessionFile).mode & 0o777, 0o600);
  });

  it("requires the API credentials, without echoing them", async () => {
    const context = setup({ env: { TELEGRAM_API_HASH: "secret-hash-value" } });
    await assert.rejects(run(["login"], context.deps), (error: Error) => error instanceof UsageError && /TELEGRAM_API_ID and TELEGRAM_API_HASH/.test(error.message) && !error.message.includes("secret-hash-value"));
    const badId = setup({ env: { TELEGRAM_API_ID: "abc", TELEGRAM_API_HASH: "secret-hash-value" } });
    await assert.rejects(run(["login"], badId.deps), (error: Error) => error instanceof UsageError && !error.message.includes("secret-hash-value"));
  });

  it("group commands need a stored session that Telegram still accepts", async () => {
    const context = setup();
    await assert.rejects(run(["remove-bot", String(FROM), "@client_bot"], context.deps), /not logged in: run tg-group-admin login/);
    const expired = await loggedIn();
    writeFileSync(expired.sessionFile, "revoked-session");
    await assert.rejects(run(["remove-bot", String(FROM), "@client_bot"], expired.deps), /no longer accepts the stored session/);
  });

  it("logout ends the session on Telegram and deletes the file", async () => {
    const context = await loggedIn();
    assert.equal(await run(["logout"], context.deps), 0);
    assert.deepEqual(context.account.calls, ["logOut", "close"]);
    assert.equal(existsSync(context.sessionFile), false);
  });

  it("keeps the session under XDG_CONFIG_HOME, or the platform's configuration directory", () => {
    assert.equal(defaultSessionFile({ XDG_CONFIG_HOME: "/xdg" }, "darwin", "/home/u"), "/xdg/telegram-hub/group-admin.session");
    assert.equal(defaultSessionFile({}, "darwin", "/Users/u"), "/Users/u/Library/Application Support/telegram-hub/group-admin.session");
    assert.equal(defaultSessionFile({}, "linux", "/home/u"), "/home/u/.config/telegram-hub/group-admin.session");
  });
});

describe("tg-group-admin groups and bots", () => {
  it("create makes a forum supergroup, adds the bots as administrators, and prints configuration the hub accepts", async () => {
    const context = await loggedIn();
    const args = ["create", "client", 'Client "A"', "--topics", "--bot", "@client_bot", "--bot", "venture_ops_bot", "--admin", "delete_messages+pin_messages+restrict_members+manage_tags"];
    assert.equal(await run(args, context.deps), 0);
    assert.deepEqual(context.account.calls, [
      "getUser @client_bot",
      "getUser @venture_ops_bot",
      'createSupergroup Client "A" true',
      `getMemberStatus ${CREATED} @client_bot`,
      `invite ${CREATED} @client_bot`,
      `setAdminRights ${CREATED} @client_bot [delete_messages,pin_messages,ban_users,manage_ranks]`,
      `getMemberStatus ${CREATED} @venture_ops_bot`,
      `invite ${CREATED} @venture_ops_bot`,
      `setAdminRights ${CREATED} @venture_ops_bot [delete_messages,pin_messages,ban_users,manage_ranks]`,
      "close",
    ]);
    assert.match(context.output(), new RegExp(`chat id ${CREATED}`));

    const line = context.lines.find((item) => item.trimStart().startsWith('"client":'))!;
    const config = parseConfig(
      { bots: { client_bot: { tokenEnv: "CLIENT_BOT_TOKEN" } }, apps: { billing: { keySha256: sha256Hex("k"), bots: ["client_bot"] } }, groups: JSON.parse(`{${line}}`) },
      { CLIENT_BOT_TOKEN: "1:x" },
    );
    assert.deepEqual(config.groups.get("client"), { key: "client", chatId: CREATED, title: 'Client "A"', bots: [] });
  });

  it("create checks its arguments and every bot before creating anything", async () => {
    const context = await loggedIn();
    await assert.rejects(run(["create", "Client!", "Client"], context.deps), /group key must match/);
    await assert.rejects(run(["create", "client", "Client", "--bot", "@client_bot", "--admin", "delete_messages+fly"], context.deps), /unknown administrator right\(s\) fly; allowed: change_info/);
    await assert.rejects(run(["create", "client", "Client", "--bot", "@client_bot", "--bot", "@a_person"], context.deps), /@a_person is not a bot/);
    assert.ok(!context.account.calls.some((call) => call.startsWith("createSupergroup")));
  });

  it("add-bot invites a bot that is not in the group and promotes it; a member is only promoted, a banned bot unbanned first", async () => {
    const context = await loggedIn();
    assert.equal(await run(["add-bot", String(TO), "@client_bot", "--admin", "manage_chat+promote_members+manage_video_chats", "--key", "client"], context.deps), 0);
    assert.deepEqual(context.account.calls.slice(2, -1), [`getMemberStatus ${TO} @client_bot`, `invite ${TO} @client_bot`, `setAdminRights ${TO} @client_bot [other,add_admins,manage_call]`]);
    assert.match(context.output(), new RegExp(`"client": \\{ "chatId": ${TO}, "title": "Client" \\}`));

    context.account.calls = [];
    context.account.statuses.set(`${TO} @client_bot`, "member");
    await run(["add-bot", String(TO), "@client_bot", "--admin", "pin_messages"], context.deps);
    assert.deepEqual(context.account.calls.slice(2, -1), [`getMemberStatus ${TO} @client_bot`, `setAdminRights ${TO} @client_bot [pin_messages]`]);

    context.account.calls = [];
    context.account.statuses.set(`${TO} @client_bot`, "banned");
    await run(["add-bot", String(TO), "@client_bot"], context.deps);
    assert.deepEqual(context.account.calls.slice(2, -1), [`getMemberStatus ${TO} @client_bot`, `setBanned ${TO} @client_bot false`, `invite ${TO} @client_bot`]);
  });

  it("remove-bot demotes an administrator, then bans and unbans it so it can be added again", async () => {
    const context = await loggedIn();
    context.account.statuses.set(`${FROM} @venture_ops_bot`, "admin");
    assert.equal(await run(["remove-bot", String(FROM), "@venture_ops_bot"], context.deps), 0);
    assert.deepEqual(context.account.calls.slice(2, -1), [
      `setAdminRights ${FROM} @venture_ops_bot []`,
      `setBanned ${FROM} @venture_ops_bot true`,
      `setBanned ${FROM} @venture_ops_bot false`,
    ]);

    context.account.calls = [];
    assert.equal(await run(["remove-bot", String(FROM), "@client_bot"], context.deps), 0);
    assert.ok(!context.account.calls.some((call) => call.startsWith("setBanned")));
    assert.match(context.output(), /@client_bot is not in "Venture"; nothing to do/);
  });

  it("move-bot adds the bot to the new group before removing it from the old one", async () => {
    const context = await loggedIn();
    context.account.statuses.set(`${FROM} @venture_ops_bot`, "member");
    assert.equal(await run(["move-bot", "@venture_ops_bot", String(FROM), String(TO), "--admin", "delete_messages"], context.deps), 0);
    assert.deepEqual(context.account.calls.slice(-5), [
      `invite ${TO} @venture_ops_bot`,
      `setAdminRights ${TO} @venture_ops_bot [delete_messages]`,
      `setBanned ${FROM} @venture_ops_bot true`,
      `setBanned ${FROM} @venture_ops_bot false`,
      "close",
    ]);
    assert.match(context.output(), new RegExp(`"<group key>": \\{ "chatId": ${TO}, "title": "Client" \\}`));
  });

  it("move-bot removes nothing when the add fails, and says so when only the removal fails", async () => {
    const failedAdd = await loggedIn();
    failedAdd.account.statuses.set(`${FROM} @venture_ops_bot`, "member");
    failedAdd.account.failing.add("invite");
    await assert.rejects(run(["move-bot", "@venture_ops_bot", String(FROM), String(TO)], failedAdd.deps), /invite refused/);
    assert.ok(!failedAdd.account.calls.some((call) => call.startsWith("setBanned")));
    assert.equal(failedAdd.account.calls.at(-1), "close");

    const failedRemove = await loggedIn();
    failedRemove.account.statuses.set(`${FROM} @venture_ops_bot`, "member");
    failedRemove.account.failing.add("setBanned");
    assert.equal(await run(["move-bot", "@venture_ops_bot", String(FROM), String(TO)], failedRemove.deps), 1);
    assert.match(failedRemove.output(), /@venture_ops_bot is now in both groups/);
    assert.match(failedRemove.output(), new RegExp(`tg-group-admin remove-bot ${FROM} @venture_ops_bot`));

    const notThere = await loggedIn();
    await assert.rejects(run(["move-bot", "@venture_ops_bot", String(FROM), String(TO)], notThere.deps), /is not in "Venture": use add-bot/);
    assert.ok(!notThere.account.calls.some((call) => call.startsWith("invite")));
  });

  it("delete asks for the title and deletes only a group the user created", async () => {
    const notCreator = await loggedIn();
    await assert.rejects(run(["delete", String(TO)], notCreator.deps), /only the creator of "Client" can delete it/);

    const wrongTitle = await loggedIn({ answers: ["venture"] });
    assert.equal(await run(["delete", String(FROM)], wrongTitle.deps), 1);
    assert.match(wrongTitle.asked[0]!, /Type its title to confirm/);
    assert.ok(!wrongTitle.account.calls.some((call) => call.startsWith("deleteGroup")));

    const confirmed = await loggedIn({ answers: ["Venture"] });
    assert.equal(await run(["delete", String(FROM)], confirmed.deps), 0);
    assert.ok(confirmed.account.calls.includes(`deleteGroup ${FROM}`));

    const unattended = await loggedIn();
    assert.equal(await run(["delete", String(FROM), "--yes"], unattended.deps), 0);
    assert.deepEqual(unattended.asked, []);
    assert.ok(unattended.account.calls.includes(`deleteGroup ${FROM}`));
  });

  it("refuses chat ids that are not supergroup ids", async () => {
    const context = await loggedIn();
    await assert.rejects(run(["add-bot", "-123456789", "@client_bot"], context.deps), /not a supergroup chat id.*basic groups are not supported/);
    await assert.rejects(run(["add-bot", "-100123456", "@client_bot"], context.deps), /not a supergroup chat id/);
    await assert.rejects(run(["add-bot", "client", "@client_bot"], context.deps), /not a supergroup chat id/);
    assert.deepEqual(context.account.calls, []);
  });

  it("accepts exactly the administrator rights that tg-hub groups add-link accepts", () => {
    assert.deepEqual(Object.keys(ADMIN_RIGHTS).sort(), [...STARTGROUP_ADMIN_RIGHTS].sort());
  });
});

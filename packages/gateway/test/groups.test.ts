import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createTelegramHub, type HubApiError, type TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { Store } from "../src/store.ts";
import { ADMIN_KEY, APP_KEY, baseConfig, ENV, GROUP, messageUpdate, OWNER, startFakeApp, startFakeTelegram, startHub, type FakeApp, type FakeTelegram, type TestHub } from "./helpers.ts";

/** Supergroups that are in no access list of the bot. */
const VENTURE_CHAT = -1003;
const LINKED_CHAT = -1004;
const OTHER_CHAT = -1005;
let nextUpdateId = 50_000;

function botMemberUpdate(chat: { id: number; type: string; title?: string }, status: string, options: { date?: number; rights?: Record<string, boolean> } = {}): TgUpdate {
  return {
    update_id: nextUpdateId++,
    my_chat_member: {
      chat,
      from: { id: OWNER, is_bot: false, first_name: "Alice" },
      date: options.date ?? 1_800_000_000,
      old_chat_member: { status: "left", user: { id: 1, is_bot: true, first_name: "Hub test" } },
      new_chat_member: { status, user: { id: 1, is_bot: true, first_name: "Hub test" }, ...options.rights },
    },
  };
}

function tokenOf(url: string): string {
  const match = /^https:\/\/t\.me\/hub_test_bot\?startgroup=(hg_[A-Za-z0-9_-]{22})(&admin=[a-z_+]+)?$/.exec(url);
  assert.ok(match, url);
  return match[1]!;
}

/** A supergroup with topics turned on, as Telegram describes it in an update. */
function forum(id: number) {
  return { id, type: "supergroup", title: "Category", is_forum: true };
}

describe("named groups", () => {
  let telegram: FakeTelegram;
  let app: FakeApp;
  let hub: TestHub | undefined;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startFakeApp();
    const config = baseConfig(app.url, { groups: { client: { chatId: GROUP, title: "Client", bots: ["ops"] }, venture: { bots: ["ops"] }, spare: {} } });
    config.bots.ops.routes.unshift({ group: "client", app: ["ops", "other"] } as never);
    hub = await startHub(telegram, config);
  });
  // The fake servers must close even when the hub failed to start, or the test process never exits.
  after(async () => {
    await hub?.close();
    await app.close();
    await telegram.close();
  });
  beforeEach(() => {
    app.received.length = 0;
    telegram.calls.length = 0;
  });

  function running(): TestHub {
    assert.ok(hub, "the hub started");
    return hub;
  }

  async function deliver(update: TgUpdate) {
    assert.equal((await running().webhook(update)).status, 200);
    await running().drain();
  }

  async function groups() {
    const response = await running().api("GET", "/admin/groups", undefined, ADMIN_KEY);
    assert.equal(response.status, 200);
    return response.body.result;
  }

  it("records the chats a bot joins, with its status and rights, even outside the access lists", async () => {
    const venture = { id: VENTURE_CHAT, type: "supergroup", title: "Venture" };
    await deliver(botMemberUpdate(venture, "administrator", { date: 1_800_000_100, rights: { can_delete_messages: true, can_pin_messages: true, can_invite_users: false } }));
    await deliver(botMemberUpdate(venture, "member", { date: 1_800_000_050 }));
    await deliver(botMemberUpdate({ id: OWNER, type: "private" }, "kicked"));

    const chats = (await groups()).chats.ops as Record<string, unknown>[];
    assert.deepEqual(chats.find((chat) => chat.chatId === VENTURE_CHAT), {
      chatId: VENTURE_CHAT,
      title: "Venture",
      type: "supergroup",
      status: "administrator",
      rights: ["can_delete_messages", "can_pin_messages"],
      changedAt: new Date(1_800_000_100_000).toISOString(),
    });
    assert.equal(chats.find((chat) => chat.chatId === OWNER), undefined, "private chats are not recorded");
    const delivered = app.events().map((event) => (event.chat as { id: number } | undefined)?.id);
    assert.ok(!delivered.includes(VENTURE_CHAT), "the venture updates stay out of the apps: the chat is in no access list");

    await deliver(botMemberUpdate(venture, "left", { date: 1_800_000_200 }));
    const left = ((await groups()).chats.ops as Record<string, unknown>[]).find((chat) => chat.chatId === VENTURE_CHAT);
    assert.equal(left?.status, "left");
    assert.equal(left?.rights, null);
  });

  it("lists the declared groups with the state of their expected bots", async () => {
    await deliver(botMemberUpdate({ id: GROUP, type: "supergroup", title: "Client" }, "member"));
    const result = await groups();
    const client = result.groups.find((group: { key: string }) => group.key === "client");
    assert.equal(client.chatId, GROUP);
    assert.equal(client.chatIdSource, "config");
    assert.deepEqual(client.bots.map((bot: Record<string, unknown>) => [bot.bot, bot.expected, bot.status]), [["ops", true, "member"]]);
    const venture = result.groups.find((group: { key: string }) => group.key === "venture");
    assert.equal(venture.chatId, null);
    assert.deepEqual(venture.bots, [{ bot: "ops", expected: true, thread: null, threadSource: null, status: "unknown" }]);
    assert.equal(((result.chats.ops as Record<string, unknown>[]).find((chat) => chat.chatId === GROUP))?.group, "client");
  });

  async function addLink(bot: string, group: string, body: unknown = {}) {
    return running().api("POST", `/admin/bots/${bot}/groups/${group}/link`, body, ADMIN_KEY);
  }

  it("add-link gives a single-use startgroup link whose /start links the group to its chat", async () => {
    const created = await addLink("ops", "venture", { admin: ["delete_messages", "pin_messages"] });
    assert.equal(created.status, 200);
    assert.match(created.body.result.url, /&admin=delete_messages\+pin_messages$/);
    const token = tokenOf(created.body.result.url);

    await deliver(messageUpdate(`/start@hub_test_bot ${token}`, { chatId: LINKED_CHAT }));
    let result = await groups();
    const venture = result.groups.find((group: { key: string }) => group.key === "venture");
    assert.equal(venture.chatId, LINKED_CHAT);
    assert.equal(venture.chatIdSource, "link");
    assert.equal(venture.bots.find((bot: { bot: string }) => bot.bot === "ops").status, "member", "the /start shows the bot is in the chat");

    await deliver(messageUpdate(`/start@hub_test_bot ${token}`, { chatId: OTHER_CHAT }));
    result = await groups();
    assert.equal(result.groups.find((group: { key: string }) => group.key === "venture").chatId, LINKED_CHAT, "a used token links nothing");
    assert.ok(running().logs.some((line) => line.includes("group link refused")));
  });

  it("a link /start reaches no app, and a configured chat id wins over a linked chat", async () => {
    await deliver(messageUpdate(`/start@hub_test_bot ${tokenOf((await addLink("ops", "client")).body.result.url)}`, { chatId: GROUP }));
    assert.equal(app.received.length, 0, "without the link, the catch-all route would deliver this /start as a command");

    await deliver(messageUpdate(`/start@hub_test_bot ${tokenOf((await addLink("ops", "client")).body.result.url)}`, { chatId: OTHER_CHAT }));
    const client = (await groups()).groups.find((group: { key: string }) => group.key === "client");
    assert.equal(client.chatId, GROUP);
    assert.equal(client.chatIdSource, "config");
    assert.equal(client.linkedChatId, OTHER_CHAT);
  });

  it("an expired link token links nothing", async () => {
    running().hub.ctx.store.createGroupLinkToken({ token: "hg_expired", group: "spare", bot: "ops", expiresAt: Date.now() - 1 });
    await deliver(messageUpdate("/start@hub_test_bot hg_expired", { chatId: OTHER_CHAT }));
    assert.equal((await groups()).groups.find((group: { key: string }) => group.key === "spare").chatId, null);
  });

  it("add-link refuses unknown rights, groups and bots", async () => {
    const badRight = await addLink("ops", "venture", { admin: ["delete_messages", "fly"] });
    assert.equal(badRight.status, 400);
    assert.match(badRight.body.description, /"fly"/);
    assert.equal((await addLink("ops", "nope")).status, 404);
    assert.equal((await addLink("nobot", "venture")).status, 404);
  });

  it("leave makes the bot leave the group's chat", async () => {
    const left = await running().api("POST", "/admin/bots/ops/groups/client/leave", undefined, ADMIN_KEY);
    assert.equal(left.status, 200);
    assert.deepEqual(telegram.callsTo("leaveChat").map((call) => call.params), [{ chat_id: GROUP }]);
    const client = (await groups()).groups.find((group: { key: string }) => group.key === "client");
    assert.equal(client.bots.find((bot: { bot: string }) => bot.bot === "ops").status, "left");

    const unknownChat = await running().api("POST", "/admin/bots/ops/groups/spare/leave", undefined, ADMIN_KEY);
    assert.equal(unknownChat.status, 409);
    assert.equal(telegram.callsTo("leaveChat").length, 1);
  });

  it("sends to a group by key: the hub fills in the chat id and keeps the access checks", async () => {
    const sdk = createTelegramHub({ url: running().url, appKey: APP_KEY, bot: "ops" });
    await sdk.send({ group: "client", text: "Hello client" });
    assert.deepEqual(telegram.callsTo("sendMessage").map((call) => call.params), [{ chat_id: GROUP, text: "Hello client" }]);

    const prompt = await sdk.ask({ group: "client", text: "Ship it?", options: ["Yes"] });
    assert.equal(prompt.chatId, GROUP);

    const refused = async (send: Promise<unknown>, status: number) => assert.rejects(send, (error: HubApiError) => error.status === status);
    await refused(sdk.send({ group: "nope", text: "x" }), 404);
    await refused(sdk.send({ group: "spare", text: "x" }), 409);
    await refused(sdk.send({ group: "venture", text: "x" }), 403);
    await refused(sdk.call("sendMessage", { chat_id: OWNER, group: "client", text: "x" }), 400);
    await refused(sdk.ask({ group: "venture", text: "x", options: ["Yes"] }), 403);
    assert.equal(telegram.callsTo("sendMessage").length, 2, "nothing refused reached Telegram");
  });

  it("routes an update from a group's chat by the group key", async () => {
    await deliver(messageUpdate("hello client", { chatId: GROUP }));
    assert.equal(app.received.length, 2, "the group route delivers to both apps; the catch-all would deliver to one");
  });
});

describe("a group that gives a bot a forum topic", () => {
  const TOPIC = 7;
  let telegram: FakeTelegram;
  let app: FakeApp;
  let hub: TestHub | undefined;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startFakeApp();
    hub = await startHub(telegram, baseConfig(app.url, { groups: { venture: { chatId: GROUP, bots: ["ops"], threads: { ops: TOPIC } } } }));
  });
  after(async () => {
    await hub?.close();
    await app.close();
    await telegram.close();
  });
  beforeEach(() => {
    app.received.length = 0;
    telegram.calls.length = 0;
  });

  function running(): TestHub {
    assert.ok(hub, "the hub started");
    return hub;
  }

  it("sends the bot's messages to the group into its topic, unless the app names a topic", async () => {
    const sdk = createTelegramHub({ url: running().url, appKey: APP_KEY, bot: "ops" });
    await sdk.send({ group: "venture", text: "by key" });
    await sdk.send({ chatId: String(GROUP), text: "by id" });
    await sdk.send({ chatId: GROUP, text: "named topic", threadId: 3 });
    await sdk.send({ chatId: OWNER, text: "private" });
    await sdk.ask({ group: "venture", text: "prompt", options: ["Yes"] });
    await sdk.broadcast({ chatIds: [GROUP, OWNER], params: { text: "broadcast" } });
    await sdk.call("sendPhoto", { chat_id: GROUP, photo: "https://example.com/a.png" });
    await sdk.call("editMessageText", { chat_id: GROUP, message_id: 100, text: "edited" });
    await running().drain();

    const sent = telegram.callsTo("sendMessage").map((call) => `${String(call.params.text)} -> ${String(call.params.chat_id)}/${String(call.params.message_thread_id)}`);
    assert.deepEqual(sent.sort(), [
      `broadcast -> ${GROUP}/${TOPIC}`,
      `broadcast -> ${OWNER}/undefined`,
      `by id -> ${GROUP}/${TOPIC}`,
      `by key -> ${GROUP}/${TOPIC}`,
      `named topic -> ${GROUP}/3`,
      `private -> ${OWNER}/undefined`,
      `prompt -> ${GROUP}/${TOPIC}`,
    ]);
    assert.equal(telegram.callsTo("sendPhoto")[0]?.params.message_thread_id, TOPIC);
    assert.equal(telegram.callsTo("editMessageText")[0]?.params.message_thread_id, undefined, "an edit has no topic parameter");
  });

  it("delivers only the group messages posted in the bot's topic", async () => {
    for (const update of [
      messageUpdate("in the topic", { chatId: GROUP, threadId: TOPIC }),
      messageUpdate("another topic", { chatId: GROUP, threadId: 3 }),
      messageUpdate("General topic", { chatId: GROUP }),
      messageUpdate("private chat"),
    ]) {
      assert.equal((await running().webhook(update)).status, 200);
    }
    await running().drain();
    assert.deepEqual(app.events().map((event) => (event.message as { text?: string } | undefined)?.text), ["in the topic", "private chat"]);
  });

  it("shows each bot's topic in the group status", async () => {
    const response = await running().api("GET", "/admin/groups", undefined, ADMIN_KEY);
    assert.equal(response.body.result.groups[0].bots[0].thread, TOPIC);
    assert.equal(response.body.result.groups[0].bots[0].threadSource, "config");
  });
});

describe("topics the hub creates for the bots of a group", () => {
  const LINKED_FORUM = -1011;
  const PROMOTED_FORUM = -1012;
  const CONFIGURED_FORUM = -1013;
  const PLAIN_CHAT = -1014;
  const REFUSED_FORUM = -1015;
  const CONFIGURED_TOPIC = 9;
  let telegram: FakeTelegram;
  let app: FakeApp;
  let hub: TestHub | undefined;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startFakeApp();
    const config = baseConfig(app.url, {
      groups: {
        category: { chatId: GROUP, title: "Category", bots: ["ops"] },
        linked: { title: "Linked" },
        promoted: {},
        configured: { chatId: CONFIGURED_FORUM, bots: ["ops"], threads: { ops: CONFIGURED_TOPIC } },
        plain: { chatId: PLAIN_CHAT, bots: ["ops"] },
        refused: { chatId: REFUSED_FORUM, bots: ["ops"] },
      },
    });
    config.bots.ops.access.chats.push(CONFIGURED_FORUM);
    hub = await startHub(telegram, config);
  });
  after(async () => {
    await hub?.close();
    await app.close();
    await telegram.close();
  });
  beforeEach(() => {
    app.received.length = 0;
    telegram.calls.length = 0;
  });

  function running(): TestHub {
    assert.ok(hub, "the hub started");
    return hub;
  }

  async function deliver(update: TgUpdate) {
    assert.equal((await running().webhook(update)).status, 200);
    await running().drain();
  }

  async function opsInGroup(group: string) {
    const response = await running().api("GET", "/admin/groups", undefined, ADMIN_KEY);
    assert.equal(response.status, 200);
    return response.body.result.groups.find((entry: { key: string }) => entry.key === group).bots.find((bot: { bot: string }) => bot.bot === "ops");
  }

  function topicCalls() {
    return telegram.callsTo("createForumTopic").map((call) => call.params);
  }

  const manageTopics = { rights: { can_manage_topics: true } };

  it("creates the topic of a bot of the group once, when it becomes an administrator with manage_topics, and uses it both ways", async () => {
    const release = telegram.hold("createForumTopic");
    assert.equal((await running().webhook(botMemberUpdate(forum(GROUP), "administrator", { ...manageTopics, date: 1_800_000_100 }))).status, 200);
    assert.equal((await running().webhook(botMemberUpdate(forum(GROUP), "administrator", { ...manageTopics, date: 1_800_000_101 }))).status, 200);
    release();
    await running().drain();
    assert.deepEqual(topicCalls(), [{ chat_id: GROUP, name: "Hub test" }], "the second update arrived while the first creation was running");
    assert.equal(telegram.callsTo("sendMessage").length, 0, "the hub sends no message of its own");
    const status = await opsInGroup("category");
    assert.equal(status.threadSource, "stored");
    const thread = status.thread as number;
    assert.ok(Number.isSafeInteger(thread) && thread > 0, String(thread));

    const sdk = createTelegramHub({ url: running().url, appKey: APP_KEY, bot: "ops" });
    await sdk.send({ group: "category", text: "into the topic" });
    assert.equal(telegram.callsTo("sendMessage")[0]?.params.message_thread_id, thread);

    app.received.length = 0;
    await deliver(messageUpdate("in the topic", { chatId: GROUP, threadId: thread }));
    await deliver(messageUpdate("another topic", { chatId: GROUP, threadId: thread + 1 }));
    assert.deepEqual(app.events().filter((event) => event.type === "message").map((event) => (event.message as { text?: string }).text), ["in the topic"]);

    await deliver(botMemberUpdate(forum(GROUP), "administrator", { ...manageTopics, date: 1_800_000_200 }));
    assert.equal(topicCalls().length, 1, "a bot that has its topic gets no other");
  });

  it("the add-link /start creates the topic of the bot it links, in the chat it links", async () => {
    const token = tokenOf((await running().api("POST", "/admin/bots/ops/groups/linked/link", { admin: ["manage_topics"] }, ADMIN_KEY)).body.result.url);
    await deliver(botMemberUpdate(forum(LINKED_FORUM), "administrator", manageTopics));
    assert.deepEqual(topicCalls(), [], "the chat is not the group's until the /start links it");

    await deliver(messageUpdate(`/start@hub_test_bot ${token}`, { chatId: LINKED_FORUM, extra: { chat: forum(LINKED_FORUM) } }));
    assert.deepEqual(topicCalls(), [{ chat_id: LINKED_FORUM, name: "Hub test" }]);
    const status = await opsInGroup("linked");
    assert.equal(status.expected, false, "the link, not the configuration, makes it a bot of the group");
    assert.equal(status.threadSource, "stored");
    assert.equal(typeof status.thread, "number");
  });

  it("a linked bot without manage_topics has no topic, says why, and gets it once promoted", async () => {
    const token = tokenOf((await running().api("POST", "/admin/bots/ops/groups/promoted/link", {}, ADMIN_KEY)).body.result.url);
    await deliver(messageUpdate(`/start@hub_test_bot ${token}`, { chatId: PROMOTED_FORUM, extra: { chat: forum(PROMOTED_FORUM) } }));
    assert.deepEqual(topicCalls(), []);
    assert.ok(running().logs.some((line) => line.includes('"level":"warn"') && line.includes("forum topic") && line.includes("manage_topics")));
    let status = await opsInGroup("promoted");
    assert.equal(status.thread, null);
    assert.equal(status.threadSource, null);
    assert.match(status.threadError, /manage_topics/);

    await deliver(botMemberUpdate(forum(PROMOTED_FORUM), "administrator", manageTopics));
    assert.deepEqual(topicCalls(), [{ chat_id: PROMOTED_FORUM, name: "Hub test" }]);
    status = await opsInGroup("promoted");
    assert.equal(status.threadSource, "stored");
    assert.equal(status.threadError, undefined);
  });

  it("a configured topic wins over a stored one, and a chat without topics gets none", async () => {
    await deliver(botMemberUpdate(forum(CONFIGURED_FORUM), "administrator", manageTopics));
    await deliver(botMemberUpdate({ id: PLAIN_CHAT, type: "supergroup", title: "Plain" }, "administrator", manageTopics));
    assert.deepEqual(topicCalls(), []);

    const store = running().hub.ctx.store;
    assert.ok(store.claimGroupTopic("configured", "ops", CONFIGURED_FORUM, Date.now(), false));
    store.finishGroupTopic("configured", "ops", CONFIGURED_FORUM, { thread: 77 }, Date.now());
    const sdk = createTelegramHub({ url: running().url, appKey: APP_KEY, bot: "ops" });
    await sdk.send({ group: "configured", text: "configured topic" });
    assert.equal(telegram.callsTo("sendMessage")[0]?.params.message_thread_id, CONFIGURED_TOPIC);
    const configured = await opsInGroup("configured");
    assert.equal(configured.thread, CONFIGURED_TOPIC);
    assert.equal(configured.threadSource, "config");
    const plain = await opsInGroup("plain");
    assert.equal(plain.thread, null);
    assert.equal(plain.threadError, undefined);
  });

  it("a refused createForumTopic leaves the bot without a topic, says why, and the next change tries again", async () => {
    telegram.failNext("createForumTopic", { error_code: 400, description: "Bad Request: not enough rights to create a topic" });
    await deliver(botMemberUpdate(forum(REFUSED_FORUM), "administrator", manageTopics));
    assert.equal(topicCalls().length, 1);
    assert.ok(running().logs.some((line) => line.includes('"level":"warn"') && line.includes("not enough rights to create a topic")));
    let status = await opsInGroup("refused");
    assert.equal(status.thread, null);
    assert.match(status.threadError, /not enough rights to create a topic/);

    await deliver(botMemberUpdate(forum(REFUSED_FORUM), "administrator", { ...manageTopics, date: 1_800_000_300 }));
    assert.equal(topicCalls().length, 2);
    status = await opsInGroup("refused");
    assert.equal(status.threadSource, "stored");
  });
});

describe("topics the hub created, after a restart", () => {
  const INTERRUPTED_FORUM = -1021;
  let telegram: FakeTelegram;
  let app: FakeApp;
  let dir: string;
  let config: ReturnType<typeof baseConfig>;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startFakeApp();
    dir = mkdtempSync(join(tmpdir(), "tg-hub-topics-"));
    config = baseConfig(app.url, { groups: { category: { chatId: GROUP, bots: ["ops"] }, interrupted: { chatId: INTERRUPTED_FORUM, bots: ["ops"] } } });
  });
  after(async () => {
    await app.close();
    await telegram.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a created topic, and does not retry by itself a creation the hub stopped in the middle of", async () => {
    const dbPath = join(dir, "hub.sqlite");
    const manageTopics = { rights: { can_manage_topics: true } };
    const first = await startHub(telegram, config, ENV, undefined, dbPath);
    let created: unknown;
    try {
      assert.equal((await first.webhook(botMemberUpdate(forum(GROUP), "administrator", manageTopics))).status, 200);
      await first.drain();
      created = (await first.api("GET", "/admin/groups", undefined, ADMIN_KEY)).body.result.groups[0].bots[0].thread;
    } finally {
      await first.close();
    }
    assert.equal(telegram.callsTo("createForumTopic").length, 1);
    assert.equal(typeof created, "number");

    const crashed = new Store(dbPath);
    assert.ok(crashed.claimGroupTopic("interrupted", "ops", INTERRUPTED_FORUM, Date.now(), false));
    crashed.close();

    telegram.calls.length = 0;
    const second = await startHub(telegram, config, ENV, undefined, dbPath);
    try {
      assert.equal((await second.webhook(botMemberUpdate(forum(GROUP), "administrator", { ...manageTopics, date: 1_800_000_500 }))).status, 200);
      assert.equal((await second.webhook(botMemberUpdate(forum(INTERRUPTED_FORUM), "administrator", manageTopics))).status, 200);
      await second.drain();
      assert.deepEqual(telegram.callsTo("createForumTopic"), [], "neither the created topic nor the interrupted one is created again");

      const sdk = createTelegramHub({ url: second.url, appKey: APP_KEY, bot: "ops" });
      await sdk.send({ group: "category", text: "after the restart" });
      assert.equal(telegram.callsTo("sendMessage")[0]?.params.message_thread_id, created);
      const groups = (await second.api("GET", "/admin/groups", undefined, ADMIN_KEY)).body.result.groups;
      const opsIn = (key: string) => groups.find((group: { key: string }) => group.key === key).bots[0];
      assert.equal(opsIn("category").thread, created);
      assert.equal(opsIn("category").threadSource, "stored");
      assert.equal(opsIn("interrupted").thread, null);
      assert.match(opsIn("interrupted").threadError, /stopped/);

      const retried = await second.api("POST", "/admin/bots/ops/groups/interrupted/topic", {}, ADMIN_KEY);
      assert.equal(retried.status, 200, "add-topic takes over the interrupted creation once a person has checked the group");
      assert.deepEqual(telegram.callsTo("createForumTopic").map((call) => call.params), [{ chat_id: INTERRUPTED_FORUM, name: "Hub test" }]);
    } finally {
      await second.close();
    }
  });
});

describe("tg-hub groups add-topic, for a bot already in the group", () => {
  const EXISTING_FORUM = -1031;
  const DEFAULT_FORUM = -1032;
  const BUSY_FORUM = -1033;
  const REFUSED_FORUM = -1034;
  const CONFIGURED_FORUM = -1035;
  let telegram: FakeTelegram;
  let app: FakeApp;
  let hub: TestHub | undefined;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startFakeApp();
    hub = await startHub(
      telegram,
      baseConfig(app.url, {
        groups: {
          existing: { chatId: EXISTING_FORUM, bots: ["ops"] },
          defaults: { chatId: DEFAULT_FORUM, bots: ["ops"] },
          busy: { chatId: BUSY_FORUM, bots: ["ops"] },
          refused: { chatId: REFUSED_FORUM, bots: ["ops"] },
          configured: { chatId: CONFIGURED_FORUM, bots: ["ops"], threads: { ops: 9 } },
          unlinked: {},
        },
      }),
    );
  });
  after(async () => {
    await hub?.close();
    await app.close();
    await telegram.close();
  });
  beforeEach(() => {
    telegram.calls.length = 0;
  });

  function running(): TestHub {
    assert.ok(hub, "the hub started");
    return hub;
  }

  function addTopic(group: string, body: unknown = {}, bot = "ops") {
    return running().api("POST", `/admin/bots/${bot}/groups/${group}/topic`, body, ADMIN_KEY);
  }

  function topicCalls() {
    return telegram.callsTo("createForumTopic").map((call) => call.params);
  }

  async function opsInGroup(group: string) {
    const response = await running().api("GET", "/admin/groups", undefined, ADMIN_KEY);
    return response.body.result.groups.find((entry: { key: string }) => entry.key === group).bots[0];
  }

  it("creates the topic with the given name, then refuses a second one", async () => {
    const created = await addTopic("existing", { name: "Ops desk" });
    assert.equal(created.status, 200);
    assert.deepEqual(topicCalls(), [{ chat_id: EXISTING_FORUM, name: "Ops desk" }]);
    const thread = created.body.result.thread;
    assert.deepEqual(created.body.result, { group: "existing", chatId: EXISTING_FORUM, thread });
    const status = await opsInGroup("existing");
    assert.equal(status.thread, thread);
    assert.equal(status.threadSource, "stored");

    const again = await addTopic("existing");
    assert.equal(again.status, 409);
    assert.match(again.body.description, /already has topic/);
    assert.equal(topicCalls().length, 1);
  });

  it("names the topic after the bot by default, and refuses while another creation is running", async () => {
    const release = telegram.hold("createForumTopic");
    const first = addTopic("busy", { name: "Busy" });
    try {
      for (let wait = 0; wait < 400 && topicCalls().length === 0; wait++) await sleep(5);
      assert.equal(topicCalls().length, 1, "the first add-topic is waiting for Telegram");
      const second = await addTopic("busy");
      assert.equal(second.status, 409);
      assert.match(second.body.description, /being created/);
    } finally {
      release();
    }
    assert.equal((await first).status, 200);

    assert.equal((await addTopic("defaults")).status, 200);
    assert.deepEqual(topicCalls(), [{ chat_id: BUSY_FORUM, name: "Busy" }, { chat_id: DEFAULT_FORUM, name: "Hub test" }]);
  });

  it("refuses a configured topic, an unknown chat, group or bot, and an invalid name", async () => {
    const configured = await addTopic("configured");
    assert.equal(configured.status, 409);
    assert.match(configured.body.description, /configuration/);
    assert.equal((await addTopic("unlinked")).status, 409);
    assert.equal((await addTopic("nope")).status, 404);
    assert.equal((await addTopic("existing", {}, "nobot")).status, 404);
    assert.equal((await addTopic("defaults", { name: "x".repeat(129) })).status, 400);
    assert.equal((await addTopic("defaults", { name: 7 })).status, 400);
    assert.deepEqual(topicCalls(), []);
  });

  it("passes on Telegram's refusal, shows it, and lets a later add-topic try again", async () => {
    telegram.failNext("createForumTopic", { error_code: 400, description: "Bad Request: not enough rights to create a topic" });
    const refused = await addTopic("refused");
    assert.equal(refused.status, 400);
    assert.match(refused.body.description, /not enough rights to create a topic/);
    assert.match((await opsInGroup("refused")).threadError, /not enough rights to create a topic/);

    assert.equal((await addTopic("refused")).status, 200);
    assert.equal(topicCalls().length, 2);
  });
});

describe("the icon of a topic the hub creates", () => {
  const ICON_FORUM = -1041;
  let telegram: FakeTelegram;
  let app: FakeApp;
  let hub: TestHub | undefined;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startFakeApp();
  });
  after(async () => {
    await app.close();
    await telegram.close();
  });
  beforeEach(() => {
    telegram.calls.length = 0;
  });
  afterEach(async () => {
    await hub?.close();
    hub = undefined;
  });

  async function addTopic(topicIcon: string | undefined) {
    const config = baseConfig(app.url, { groups: { icon: { chatId: ICON_FORUM, bots: ["ops"] } } });
    if (topicIcon !== undefined) (config.bots.ops as Record<string, unknown>).topicIcon = topicIcon;
    hub = await startHub(telegram, config);
    const response = await hub.api("POST", "/admin/bots/ops/groups/icon/topic", {}, ADMIN_KEY);
    assert.equal(response.status, 200);
    return telegram.callsTo("createForumTopic").map((call) => call.params);
  }

  it("is passed to createForumTopic when the setting matches a sticker, with or without the variation selector", async () => {
    assert.deepEqual(await addTopic("\u{1F4A1}"), [{ chat_id: ICON_FORUM, name: "Hub test", icon_custom_emoji_id: "icon-bulb" }]);
    await hub?.close();
    telegram.calls.length = 0;
    assert.deepEqual(await addTopic("❗"), [{ chat_id: ICON_FORUM, name: "Hub test", icon_custom_emoji_id: "icon-bang" }]);
    assert.equal(telegram.callsTo("getForumTopicIconStickers").length, 1);
  });

  it("creates the topic without an icon, and says so, when no sticker matches", async () => {
    assert.deepEqual(await addTopic("\u{1F916}"), [{ chat_id: ICON_FORUM, name: "Hub test" }]);
    assert.ok(hub?.logs.some((line) => line.includes('"level":"warn"') && line.includes("topic icon not found")));
  });

  it("creates the topic without an icon when the sticker list cannot be fetched", async () => {
    telegram.failNext("getForumTopicIconStickers", { error_code: 500, description: "Internal Server Error" });
    assert.deepEqual(await addTopic("\u{1F4A1}"), [{ chat_id: ICON_FORUM, name: "Hub test" }]);
    assert.ok(hub?.logs.some((line) => line.includes("topic icon not found")));
  });

  it("makes no extra call for a bot without topicIcon", async () => {
    assert.deepEqual(await addTopic(undefined), [{ chat_id: ICON_FORUM, name: "Hub test" }]);
    assert.equal(telegram.callsTo("getForumTopicIconStickers").length, 0);
  });
});

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createTelegramHub, type HubApiError, type TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { ADMIN_KEY, APP_KEY, baseConfig, GROUP, messageUpdate, OWNER, startFakeApp, startFakeTelegram, startHub, type FakeApp, type FakeTelegram, type TestHub } from "./helpers.ts";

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
    assert.deepEqual(venture.bots, [{ bot: "ops", expected: true, status: "unknown" }]);
    assert.equal(((result.chats.ops as Record<string, unknown>[]).find((chat) => chat.chatId === GROUP))?.group, "client");
  });

  async function addLink(bot: string, group: string, body: unknown = {}) {
    return running().api("POST", `/admin/bots/${bot}/groups/${group}/link`, body, ADMIN_KEY);
  }

  function tokenOf(url: string): string {
    const match = /^https:\/\/t\.me\/hub_test_bot\?startgroup=(hg_[A-Za-z0-9_-]{22})(&admin=[a-z_+]+)?$/.exec(url);
    assert.ok(match, url);
    return match[1]!;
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
  });
});

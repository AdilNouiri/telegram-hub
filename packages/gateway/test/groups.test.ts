import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { TgUpdate } from "@telegram-hub/sdk";
import { ADMIN_KEY, baseConfig, GROUP, OWNER, startFakeApp, startFakeTelegram, startHub, type FakeApp, type FakeTelegram, type TestHub } from "./helpers.ts";

/** A supergroup that is in no access list of the bot. */
const VENTURE_CHAT = -1003;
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
    hub = await startHub(
      telegram,
      baseConfig(app.url, { groups: { client: { chatId: GROUP, title: "Client", bots: ["ops"] }, venture: { bots: ["ops"] } } }),
    );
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
});

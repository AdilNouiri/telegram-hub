import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig, type BotConfig } from "../src/config.ts";
import { parseCommand } from "../src/events.ts";
import { route, type RouteLookups } from "../src/router.ts";
import { callbackUpdate, ENV, GROUP, memberUpdate, MEMBER, messageUpdate, OWNER, STRANGER } from "./helpers.ts";

function bot(routes: unknown[], extra: Record<string, unknown> = {}): BotConfig {
  const app = (name: string) => ({ keyEnv: "OPS_APP_KEY", bots: ["b"], deliveryUrl: `http://app.test/${name}`, signingSecretEnv: "OPS_SIGNING_SECRET" });
  const config = parseConfig(
    { bots: { b: { tokenEnv: "OPS_BOT_TOKEN", roles: { admin: [OWNER] }, routes, ...extra } }, apps: { a: app("a"), b: app("b"), c: app("c") } },
    ENV,
  );
  return config.bots.get("b")!;
}

const none: RouteLookups = { textPromptFor: () => undefined, senderOf: () => undefined, groupChat: () => undefined, botThread: () => undefined };

function target(decision: ReturnType<typeof route>): string {
  if (decision.action === "deliver") return decision.apps.join(",");
  if (decision.action === "drop") return `drop:${decision.reason}`;
  return decision.action;
}

describe("router", () => {
  it("parses commands, @botname suffixes and deep-link payloads", () => {
    assert.deepEqual(parseCommand("/Status now", "hub_bot"), { command: "status", args: "now" });
    assert.deepEqual(parseCommand("/status@hub_bot", "hub_bot"), { command: "status", args: "" });
    assert.equal(parseCommand("/status@other_bot", "hub_bot"), undefined);
    assert.deepEqual(parseCommand("/start inv_abc-123"), { command: "start", args: "inv_abc-123" });
    assert.equal(parseCommand("hello /status"), undefined);
  });

  it("routes by command, deep-link payload, callback prefix, chat+thread and update kind", () => {
    const b = bot([
      { command: ["status", "stats"], app: "a" },
      { startPayload: "inv_", app: "b" },
      { callbackPrefix: "rv", app: "b" },
      { chat: GROUP, thread: 42, app: "c" },
      { update: "my_chat_member", app: ["a", "b"] },
      { app: "a" },
    ]);
    assert.equal(target(route(b, messageUpdate("/stats"), none)), "a");
    assert.equal(target(route(b, messageUpdate("/start inv_123"), none)), "b");
    assert.equal(target(route(b, messageUpdate("/start other"), none)), "a");
    assert.equal(target(route(b, callbackUpdate("rv:approve:1"), none)), "b");
    assert.equal(target(route(b, callbackUpdate("rvx:1"), none)), "a");
    assert.equal(target(route(b, messageUpdate("hi", { chatId: GROUP, threadId: 42 }), none)), "c");
    assert.equal(target(route(b, messageUpdate("hi", { chatId: GROUP, threadId: 7 }), none)), "a");
    assert.equal(target(route(b, memberUpdate(OWNER, "kicked"), none)), "a,b");
  });

  it("applies routes in configuration order and drops what nothing matches", () => {
    const b = bot([{ chat: GROUP, app: "c" }, { command: "status", app: "a" }]);
    assert.equal(target(route(b, messageUpdate("/status", { chatId: GROUP }), none)), "c");
    assert.equal(target(route(b, messageUpdate("hello"), none)), "drop:unrouted");
  });

  it("matches edited messages only when the route allows that update kind", () => {
    const b = bot([{ update: "edited_message", app: "b" }, { update: "message", app: "a" }]);
    assert.equal(target(route(b, messageUpdate("fixed", { edited: true }), none)), "b");
    assert.equal(target(route(b, messageUpdate("new"), none)), "a");
  });

  it("gives prompts and replies precedence over routes; commands in a reply still use routes", () => {
    const b = bot([{ app: "a" }]);
    const lookups: RouteLookups = {
      textPromptFor: (_chat, messageId) => (messageId === 10 ? "p1" : undefined),
      senderOf: (_chat, messageId) => (messageId === 20 ? "c" : undefined),
      groupChat: () => undefined,
      botThread: () => undefined,
    };
    assert.equal(target(route(b, callbackUpdate("h:abc:1:0"), lookups)), "prompt-press");
    assert.equal(target(route(b, messageUpdate("Bob", { replyTo: 10 }), lookups)), "prompt-reply");
    assert.equal(target(route(b, messageUpdate("thanks", { replyTo: 20 }), lookups)), "c");
    assert.equal(target(route(b, messageUpdate("/status", { replyTo: 20 }), lookups)), "a");
    assert.equal(target(route(b, messageUpdate("unrelated", { replyTo: 30 }), lookups)), "a");
  });

  it("drops updates from chats and users outside the bot access lists", () => {
    const b = bot([{ app: "a" }], { access: { chats: [OWNER, GROUP], users: [MEMBER], roles: ["admin"] } });
    assert.equal(target(route(b, messageUpdate("hi", { chatId: STRANGER }), none)), "drop:unauthorized");
    assert.equal(target(route(b, messageUpdate("hi", { chatId: GROUP, userId: STRANGER }), none)), "drop:unauthorized");
    assert.equal(target(route(b, messageUpdate("hi", { chatId: GROUP, userId: MEMBER }), none)), "a");
    assert.equal(target(route(b, messageUpdate("hi", { chatId: GROUP, userId: OWNER }), none)), "a");
    assert.equal(target(route(b, callbackUpdate("h:abc:1:0", { chatId: STRANGER, userId: STRANGER }), none)), "drop:unauthorized");
  });

  it("routes by group key to the chat the lookups resolve for the group", () => {
    const app = (name: string) => ({ keyEnv: "OPS_APP_KEY", bots: ["b"], deliveryUrl: `http://app.test/${name}`, signingSecretEnv: "OPS_SIGNING_SECRET" });
    const config = parseConfig(
      { bots: { b: { tokenEnv: "OPS_BOT_TOKEN", routes: [{ group: ["client", "venture"], app: "a" }, { app: "b" }] } }, apps: { a: app("a"), b: app("b") }, groups: { client: {}, venture: {} } },
      ENV,
    );
    const b = config.bots.get("b")!;
    const known: RouteLookups = { ...none, groupChat: (key) => (key === "venture" ? GROUP : undefined) };
    assert.equal(target(route(b, messageUpdate("hi", { chatId: GROUP }), known)), "a");
    assert.equal(target(route(b, memberUpdate(GROUP, "member"), known)), "a");
    assert.equal(target(route(b, messageUpdate("hi", { chatId: MEMBER }), known)), "b");
    assert.equal(target(route(b, messageUpdate("hi", { chatId: GROUP }), none)), "b", "a group whose chat is not known matches no chat");
  });

  it("in a group that gives the bot a topic, routes only the messages posted in that topic", () => {
    const b = bot([{ app: "a" }]);
    const lookups: RouteLookups = { ...none, senderOf: (_chat, messageId) => (messageId === 20 ? "b" : undefined), botThread: (chatId) => (chatId === GROUP ? 42 : undefined) };
    assert.equal(target(route(b, messageUpdate("/status", { chatId: GROUP, threadId: 42 }), lookups)), "a");
    assert.equal(target(route(b, messageUpdate("fixed", { chatId: GROUP, threadId: 42, edited: true }), lookups)), "a");
    assert.equal(target(route(b, messageUpdate("/status", { chatId: GROUP, threadId: 7 }), lookups)), "drop:other-thread");
    assert.equal(target(route(b, messageUpdate("/status", { chatId: GROUP }), lookups)), "drop:other-thread", "the General topic has no thread id");
    assert.equal(target(route(b, messageUpdate("fixed", { chatId: GROUP, threadId: 7, edited: true }), lookups)), "drop:other-thread");
    assert.equal(target(route(b, messageUpdate("thanks", { chatId: GROUP, threadId: 7, replyTo: 20 }), lookups)), "b", "a reply to an app's message still reaches that app");
    assert.equal(target(route(b, messageUpdate("/status", { chatId: GROUP, threadId: 7, replyTo: 20 }), lookups)), "drop:other-thread", "a command goes through the routes");
    assert.equal(target(route(b, callbackUpdate("rv:1", { chatId: GROUP }), lookups)), "a", "a button click belongs to the bot's own message");
    assert.equal(target(route(b, memberUpdate(GROUP, "member"), lookups)), "a");
    assert.equal(target(route(b, messageUpdate("hi"), lookups)), "a", "other chats are not affected");
  });

  it("drops instead of falling through when a matching route's access fails", () => {
    const b = bot([{ command: "deploy", access: { roles: ["admin"] }, app: "b" }, { app: "a" }]);
    assert.equal(target(route(b, messageUpdate("/deploy", { chatId: MEMBER }), none)), "drop:unauthorized");
    assert.equal(target(route(b, messageUpdate("/deploy", { chatId: OWNER }), none)), "b");
  });
});

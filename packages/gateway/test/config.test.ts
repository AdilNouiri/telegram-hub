import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigError, deriveWebhookSecret, parseConfig, sha256Hex } from "../src/config.ts";
import { baseConfig, ENV, SIGNING_SECRET } from "./helpers.ts";

function problems(raw: unknown, env: Record<string, string> = ENV): string[] {
  try {
    parseConfig(raw, env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  assert.fail("expected a ConfigError");
}

describe("config", () => {
  it("accepts the minimal send-only configuration", () => {
    const config = parseConfig(
      { bots: { notify: { tokenEnv: "NOTIFY_BOT_TOKEN" } }, apps: { billing: { keySha256: sha256Hex("k"), bots: ["notify"] } } },
      { NOTIFY_BOT_TOKEN: "1:x" },
    );
    assert.equal(config.bots.get("notify")?.transport, "polling");
    assert.equal(config.apps.get("billing")?.deliveryUrl, undefined);
  });

  it("derives a webhook secret within Telegram's 1-256 [A-Za-z0-9_-] range", () => {
    const config = parseConfig(baseConfig("http://app.test"), ENV);
    const secret = config.bots.get("ops")!.webhookSecret;
    assert.match(secret, /^[A-Za-z0-9_-]{1,256}$/);
    assert.equal(secret, deriveWebhookSecret(ENV.HUB_WEBHOOK_SECRET, "ops"));
  });

  it("lists every problem with its path", () => {
    const raw = baseConfig("http://app.test");
    raw.bots.ops.routes = [
      { command: "Bad-Command", app: "ops" },
      { callbackPrefix: "h", app: "ops" },
      { app: "ghost" },
      { update: ["poll"], app: "ops" },
    ] as never;
    const found = problems(raw, { ...ENV, OPS_BOT_TOKEN: "" });
    assert.ok(found.some((p) => p.startsWith("bots.ops.routes[0].command[0]")), found.join("\n"));
    assert.ok(found.some((p) => p.includes("reserved for hub prompts")));
    assert.ok(found.some((p) => p.includes('unknown app "ghost"')));
    assert.ok(found.some((p) => p.includes("unknown update kind")));
    assert.ok(found.some((p) => p.includes("missing variable(s): OPS_BOT_TOKEN")));
  });

  it("refuses a route to an app that cannot receive events or may not use the bot", () => {
    const raw = baseConfig("http://app.test");
    (raw.apps as Record<string, unknown>).sender = { keySha256: sha256Hex("s"), bots: [] };
    raw.bots.ops.routes.push({ app: "sender" } as never);
    const found = problems(raw);
    assert.ok(found.some((p) => p.includes('does not list bot "ops"')));
    assert.ok(found.some((p) => p.includes("has no `deliveryUrl`")));
  });

  it("needs publicUrl and HUB_WEBHOOK_SECRET for webhook transport", () => {
    const raw = { transport: "webhook", bots: { a: { tokenEnv: "A" } }, apps: { x: { keySha256: sha256Hex("k"), bots: ["a"] } } };
    const found = problems(raw, { A: "1:x" });
    assert.ok(found.some((p) => p.includes("needs `publicUrl`")));
    assert.ok(found.some((p) => p.includes("HUB_WEBHOOK_SECRET")));
  });

  it("accepts the documented example configuration", () => {
    const path = fileURLToPath(new URL("../../../examples/hub.config.example.json", import.meta.url));
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const env = { OPS_BOT_TOKEN: "1:x", ALERTS_BOT_TOKEN: "2:y", HUB_WEBHOOK_SECRET: ENV.HUB_WEBHOOK_SECRET, OPS_API_SIGNING_SECRET: SIGNING_SECRET, AGENTS_SIGNING_SECRET: SIGNING_SECRET, REVIEW_SIGNING_SECRET: SIGNING_SECRET, REVIEW_APP_KEY: "k" };
    const config = parseConfig(raw, env);
    assert.deepEqual(config.apps.get("ops-api")?.bots, ["ops", "alerts"]);
  });

  it("accepts several key hashes so an app key can be rotated", () => {
    const raw = { bots: { a: { tokenEnv: "A" } }, apps: { x: { keySha256: [sha256Hex("old"), sha256Hex("new")], bots: ["a"] } } };
    assert.equal(parseConfig(raw, { A: "1:x" }).apps.get("x")?.keyHashes.length, 2);
    const empty = { bots: { a: { tokenEnv: "A" } }, apps: { x: { keySha256: [], bots: ["a"] } } };
    assert.ok(problems(empty, { A: "1:x" }).some((p) => p.includes("at least one hash")));
  });

  it("accepts named groups and reports their problems with paths", () => {
    const raw = baseConfig("http://app.test", {
      groups: { client: { chatId: -1001234567890, title: "Client", bots: ["ops"] }, venture: { bots: ["ops"] } },
    });
    const config = parseConfig(raw, ENV);
    assert.deepEqual(config.groups.get("client"), { key: "client", chatId: -1001234567890, title: "Client", bots: ["ops"] });
    assert.deepEqual(config.groups.get("venture"), { key: "venture", bots: ["ops"] });

    const bad = baseConfig("http://app.test", {
      groups: {
        Client: { bots: ["ops"] },
        a: { chatId: 42, bots: ["ghost"] },
        b: { chatId: -100, colour: "red" },
        c: { chatId: -100 },
      },
    });
    const found = problems(bad);
    assert.ok(found.some((p) => p.startsWith("groups.Client: group key must match")), found.join("\n"));
    assert.ok(found.some((p) => p.startsWith("groups.a.chatId: must be a negative integer")));
    assert.ok(found.some((p) => p === 'groups.a.bots: unknown bot "ghost"'));
    assert.ok(found.some((p) => p.startsWith("groups.b.colour: unknown key")));
    assert.ok(found.some((p) => p === 'groups.c.chatId: chat -100 is already the chat of group "b"'));
  });

  it("accepts a forum topic per bot of a group and refuses the others", () => {
    const raw = baseConfig("http://app.test", { groups: { venture: { chatId: -1001234567890, bots: ["ops"], threads: { ops: 7 } } } });
    assert.deepEqual(parseConfig(raw, ENV).groups.get("venture")?.threads, new Map([["ops", 7]]));

    const bad = baseConfig("http://app.test", { groups: { a: { bots: ["ops"], threads: { ops: 0 } }, b: { threads: { ops: 7 } }, c: { bots: ["ops"], threads: [7] } } });
    const found = problems(bad);
    assert.ok(found.some((p) => p.startsWith("groups.a.threads.ops: must be a positive integer")), found.join("\n"));
    assert.ok(found.some((p) => p === 'groups.b.threads.ops: bot "ops" is not in groups.b.bots'));
    assert.ok(found.some((p) => p.startsWith("groups.c.threads: must be an object")));
  });

  it("keeps a bot's topicIcon and refuses a wrong one", () => {
    const raw = baseConfig("http://app.test");
    (raw.bots.ops as Record<string, unknown>).topicIcon = "\u{1F4A1}";
    assert.equal(parseConfig(raw, ENV).bots.get("ops")?.topicIcon, "\u{1F4A1}");
    for (const bad of [5, "", "x".repeat(17)]) {
      (raw.bots.ops as Record<string, unknown>).topicIcon = bad;
      assert.ok(problems(raw).some((p) => p.startsWith("bots.ops.topicIcon:")), String(bad));
    }
  });

  it("refuses a route to an undeclared group", () => {
    const raw = baseConfig("http://app.test", { groups: { client: {} } });
    raw.bots.ops.routes = [{ group: ["client", "ghost"], app: "ops" }] as never;
    assert.deepEqual(problems(raw), ['bots.ops.routes[0].group: unknown group "ghost"']);
  });

  it("refuses hub-owned methods in extraMethods and unknown keys", () => {
    const raw = { ...baseConfig("http://app.test"), options: { extraMethods: ["setWebhook"], typo: 1 } };
    const found = problems(raw);
    assert.ok(found.some((p) => p.includes('"setWebhook" is reserved')));
    assert.ok(found.some((p) => p.startsWith("options.typo: unknown key")));
  });
});

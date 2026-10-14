import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verifySignature } from "@adilnouiri/telegram-hub-sdk";
import { backoffMs } from "../src/queue.ts";
import { ADMIN_KEY, baseConfig, ENV, messageUpdate, SIGNING_SECRET, startFakeApp, startFakeTelegram, startHub, type FakeApp, type FakeTelegram, type TestHub } from "./helpers.ts";

describe("backoff", () => {
  it("doubles from the base delay, caps it and stays within ±20% jitter", () => {
    assert.equal(backoffMs(1, 1000, 60_000, () => 0.5), 1000);
    assert.equal(backoffMs(4, 1000, 60_000, () => 0.5), 8000);
    assert.equal(backoffMs(20, 1000, 60_000, () => 0.5), 60_000);
    assert.equal(backoffMs(1, 1000, 60_000, () => 0), 800);
    assert.equal(backoffMs(1, 1000, 60_000, () => 1), 1200);
  });
});

describe("delivery queue", () => {
  let telegram: FakeTelegram;
  let app: FakeApp;
  let hub: TestHub;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startFakeApp();
    hub = await startHub(telegram, baseConfig(app.url));
  });
  after(async () => {
    await hub.close();
    await app.close();
    await telegram.close();
  });

  it("delivers a signed event that verifies with the app's secret", async () => {
    await hub.webhook(messageUpdate("hello"));
    await hub.drain();
    const request = app.received.at(-1)!;
    verifySignature({
      secret: SIGNING_SECRET,
      timestamp: request.headers["x-hub-timestamp"] as string,
      signature: request.headers["x-hub-signature"] as string,
      rawBody: request.body,
    });
    assert.equal(request.headers["x-hub-event-type"], "message");
  });

  it("retries with backoff, dead-letters after maxDeliveryAttempts, then replays", async () => {
    app.received.length = 0;
    app.statuses.push(500, 503, 502);
    await hub.webhook(messageUpdate("will fail"));
    await hub.drain();
    assert.equal(app.received.length, 3, "three attempts (maxDeliveryAttempts = 3)");
    const dead = await hub.api("GET", "/admin/jobs?status=dead", undefined, ADMIN_KEY);
    assert.equal(dead.status, 200);
    assert.equal(dead.body.result.jobs.length, 1);
    assert.equal(dead.body.result.jobs[0].lastError, "app answered HTTP 502");
    assert.equal(dead.body.result.jobs[0].payload, undefined, "payload hidden unless asked for");

    const replay = await hub.api("POST", "/admin/jobs/replay", { id: dead.body.result.jobs[0].id }, ADMIN_KEY);
    assert.equal(replay.body.result.replayed, 1);
    await hub.drain();
    assert.equal(app.received.length, 4);
    const afterReplay = await hub.api("GET", "/admin/jobs?status=dead", undefined, ADMIN_KEY);
    assert.equal(afterReplay.body.result.jobs.length, 0);
  });

  it("keeps per-chat order: a later event waits while an earlier one is retrying", async () => {
    app.received.length = 0;
    app.statuses.push(500);
    await hub.webhook(messageUpdate("first"));
    await hub.webhook(messageUpdate("second"));
    await hub.drain();
    const texts = app.events().map((event) => event.text);
    assert.deepEqual(texts, ["first", "first", "second"]);
  });

  it("with the default options, keeps retrying a delivery to a down app for at least six hours", async () => {
    let clock = Date.now();
    const down = await startHub(telegram, baseConfig("http://127.0.0.1:9", { options: {} }), ENV, () => clock);
    try {
      await down.webhook(messageUpdate("sent while the app redeploys"));
      const firstAttempt = clock;
      await down.hub.queue.drain();
      for (let next = down.hub.ctx.store.nextDueAt(); next !== undefined; next = down.hub.ctx.store.nextDueAt()) {
        clock = next;
        await down.hub.queue.drain();
      }
      const dead = await down.api("GET", "/admin/jobs?status=dead", undefined, ADMIN_KEY);
      assert.equal(dead.body.result.jobs.length, 1);
      const hours = (clock - firstAttempt) / 3_600_000;
      assert.ok(hours >= 6, `last attempt ${hours.toFixed(2)} hours after the first`);
    } finally {
      await down.close();
    }
  });

  it("refuses admin calls without the admin key", async () => {
    const response = await hub.api("GET", "/admin/jobs", undefined, "wrong");
    assert.equal(response.status, 401);
  });
});

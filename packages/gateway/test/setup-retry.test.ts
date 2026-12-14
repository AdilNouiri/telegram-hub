import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config.ts";
import { createHub } from "../src/hub.ts";
import { createLogger } from "../src/log.ts";
import { baseConfig, ENV, OWNER, startFakeTelegram, type FakeTelegram } from "./helpers.ts";

/** Fails the first `failures` getMe calls as undici does when the connection times out, and resolves `done` once `doneMethod` was answered. */
function flakyFetch(failures: number, doneMethod: string) {
  let left = failures;
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => (resolveDone = resolve));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/getMe") && left > 0) {
      left--;
      throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    }
    const response = await fetch(input, init);
    if (url.endsWith(`/${doneMethod}`)) resolveDone();
    return response;
  }) as typeof fetch;
  return { fetchImpl, done };
}

function hubWith(telegram: FakeTelegram, fetchImpl: typeof fetch, logs: string[]) {
  const config = parseConfig(baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } }), ENV);
  return createHub(config, {
    dbPath: ":memory:",
    telegramApiUrl: telegram.url,
    fetch: fetchImpl,
    logger: createLogger("debug", (line) => logs.push(line)),
    setupRetryDelaysMs: [1, 1],
  });
}

const levels = (logs: string[]) => logs.map((line) => (JSON.parse(line) as { level: string; msg: string }));

describe("bot setup at startup", () => {
  it("retries after a network error and finishes the setup without an alert", async () => {
    const telegram = await startFakeTelegram();
    const logs: string[] = [];
    const { fetchImpl, done } = flakyFetch(1, "setMyCommands");
    const hub = hubWith(telegram, fetchImpl, logs);
    try {
      await hub.start();
      await done;
      assert.equal(telegram.callsTo("setWebhook").length, 1);
      assert.equal(telegram.callsTo("setMyCommands").length, 1);
      assert.equal(telegram.callsTo("sendMessage").length, 0, "no alert for a network error that went away");
      assert.ok(!levels(logs).some((entry) => entry.level === "error"), "nothing reaches the error reporter");
      assert.ok(levels(logs).some((entry) => entry.level === "warn" && entry.msg.includes("retrying")));
    } finally {
      await hub.stop();
      await telegram.close();
    }
  });

  it("alerts once the retries are used up", async () => {
    const telegram = await startFakeTelegram();
    const logs: string[] = [];
    const { fetchImpl, done } = flakyFetch(3, "sendMessage");
    const hub = hubWith(telegram, fetchImpl, logs);
    try {
      await hub.start();
      await done;
      assert.deepEqual(
        telegram.callsTo("sendMessage").map((call) => call.params.text),
        ["[telegram-hub] bot ops: setup failed at startup: getMe: network error (UND_ERR_CONNECT_TIMEOUT)"],
      );
      assert.equal(levels(logs).filter((entry) => entry.level === "error").length, 1);
      assert.equal(telegram.callsTo("setWebhook").length, 0);
    } finally {
      await hub.stop();
      await telegram.close();
    }
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTelegramClient, TelegramNetworkError } from "../src/telegram.ts";
import { BOT_TOKEN } from "./helpers.ts";

/** A fetch that answers after `delayMs`, unless the request is aborted first. */
function slowFetch(delayMs: number): typeof fetch {
  return (_input, init) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ ok: true, result: { message_id: 1 } })), delayMs);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal!.reason);
      });
    });
}

describe("Telegram client", () => {
  it("gives a method that sends a file more time than the other methods", async () => {
    const client = createTelegramClient(BOT_TOKEN, "https://api.telegram.invalid", slowFetch(50), 20, 200);
    await assert.rejects(client.call("sendMessage", { chat_id: 1, text: "hi" }), TelegramNetworkError);
    assert.deepEqual(await client.call("sendVideo", { chat_id: 1, video: "https://example.com/v.mp4" }), { message_id: 1 });
  });
});

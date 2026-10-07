import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_OPTIONS } from "../src/config.ts";
import { RateLimiter } from "../src/rate-limit.ts";

function limiter() {
  let clock = 1_000_000;
  const instance = new RateLimiter({ ...DEFAULT_OPTIONS.rateLimits }, () => clock);
  return { instance, advance: (ms: number) => (clock += ms) };
}

describe("rate limiter (Telegram FAQ limits)", () => {
  it("spaces messages to one private chat by one second, without delaying other chats", () => {
    const { instance } = limiter();
    assert.equal(instance.reserveChat("b", 1), 0);
    assert.equal(instance.reserveChat("b", 1), 1000);
    assert.equal(instance.reserveChat("b", 1), 2000);
    assert.equal(instance.reserveChat("b", 2), 0);
  });

  it("keeps a group at 20 messages per minute", () => {
    const { instance, advance } = limiter();
    assert.equal(instance.reserveChat("b", -100), 0);
    advance(1000);
    assert.equal(instance.reserveChat("b", -100), 2000, "a group waits 3 s between messages");
    assert.equal(instance.reserveChat("b", "@channel"), 0);
    assert.equal(instance.reserveChat("b", "@channel"), 3000);
  });

  it("keeps a bot at 30 calls per second overall", () => {
    const { instance } = limiter();
    for (let call = 0; call < 30; call++) instance.reserveGlobal("b");
    const wait = instance.reserveGlobal("b");
    assert.ok(wait >= 999 && wait <= 1001, `31st call waits about one second, got ${wait}`);
    assert.equal(instance.reserveGlobal("other-bot"), 0, "limits are per bot");
  });

  it("refuses without reserving when the wait exceeds maxWaitMs, and honours retry_after", () => {
    const { instance } = limiter();
    instance.penalize("b", 1, 30);
    assert.equal(instance.reserveChat("b", 1, 10_000), undefined);
    assert.equal(instance.chatDelay("b", 1), 30_000);
    assert.equal(instance.reserveChat("b", 1, 60_000), 30_000);
  });
});

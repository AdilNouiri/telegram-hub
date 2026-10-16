import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createTelegramHub,
  escapeHtml,
  escapeMarkdownV2,
  escapeMarkdownV2Code,
  fetchHandler,
  HubSignatureError,
  memoryIdempotencyStore,
  nodeHandler,
  runOnce,
  signPayload,
  verifyAndParse,
  verifySignature,
  type HubEvent,
} from "../src/index.ts";

const SECRET = "sdk-test-signing-secret-000000000000000";
const event = { id: "ops:1", type: "command", bot: "ops", updateId: 1, receivedAt: "2026-01-01T00:00:00.000Z", command: "status", args: "", update: { update_id: 1 } };
const body = JSON.stringify(event);

function signedHeaders(raw = body, at = Date.now(), secret = SECRET) {
  const timestamp = Math.floor(at / 1000);
  return { "x-hub-timestamp": String(timestamp), "x-hub-signature": signPayload(secret, timestamp, raw) };
}

describe("signature", () => {
  it("accepts a valid signature and parses the event", () => {
    const parsed = verifyAndParse({ signingSecret: SECRET }, signedHeaders(), body);
    assert.equal(parsed.type, "command");
    assert.equal(parsed.type === "command" && parsed.command, "status");
  });

  it("rejects a wrong secret, a modified body and missing headers", () => {
    assert.throws(() => verifyAndParse({ signingSecret: SECRET }, signedHeaders(body, Date.now(), "another-secret-000000000000000000000"), body), HubSignatureError);
    assert.throws(() => verifyAndParse({ signingSecret: SECRET }, signedHeaders(), body.replace("status", "deploy")), HubSignatureError);
    assert.throws(() => verifyAndParse({ signingSecret: SECRET }, {}, body), HubSignatureError);
    assert.throws(() => verifyAndParse({ signingSecret: SECRET }, { ...signedHeaders(), "x-hub-signature": "v1=zz" }, body), HubSignatureError);
  });

  it("rejects a replay outside the tolerance window", () => {
    const old = signedHeaders(body, Date.now() - 10 * 60_000);
    assert.throws(() => verifyAndParse({ signingSecret: SECRET }, old, body), /outside the accepted window/);
    assert.doesNotThrow(() => verifyAndParse({ signingSecret: SECRET, toleranceSeconds: 3600 }, old, body));
  });

  it("signs the exact bytes: timestamp, a dot, then the body", () => {
    const signature = signPayload(SECRET, 1700000000, "{}");
    assert.match(signature, /^v1=[0-9a-f]{64}$/);
    verifySignature({ secret: SECRET, timestamp: "1700000000", signature, rawBody: Buffer.from("{}"), now: 1700000000_000 });
  });

  it("accepts the old and the new secret during a rotation", () => {
    const signedWithOld = signedHeaders(body, Date.now(), "old-signing-secret-000000000000000000000");
    assert.equal(verifyAndParse({ signingSecret: [SECRET, "old-signing-secret-000000000000000000000"] }, signedWithOld, body).id, "ops:1");
    assert.throws(() => verifyAndParse({ signingSecret: [SECRET] }, signedWithOld, body), HubSignatureError);
  });

  it("accepts Headers objects and Uint8Array bodies", () => {
    const headers = new Headers(signedHeaders());
    assert.equal(verifyAndParse({ signingSecret: SECRET }, headers, new TextEncoder().encode(body)).id, "ops:1");
  });

  it("finds a record's headers whatever the case of their names, and reads a name given in two cases as a repeated header", () => {
    const { "x-hub-timestamp": timestamp, "x-hub-signature": signature } = signedHeaders();
    const wrong = `v1=${"0".repeat(64)}`;
    assert.equal(verifyAndParse({ signingSecret: SECRET }, { "X-Hub-Timestamp": timestamp, "X-Hub-Signature": signature }, body).id, "ops:1");
    assert.equal(verifyAndParse({ signingSecret: SECRET }, { "x-hub-timestamp": timestamp, "X-Hub-Signature": signature, "x-hub-signature": wrong }, body).id, "ops:1");
    assert.throws(() => verifyAndParse({ signingSecret: SECRET }, { "x-hub-timestamp": timestamp, "X-Hub-Signature": wrong, "x-hub-signature": signature }, body), HubSignatureError);
  });
});

describe("receiver adapters", () => {
  it("node handler: 200 on a valid event, 401 on a bad signature, 500 when the handler throws", async () => {
    const received: HubEvent[] = [];
    let fail = false;
    const server = createServer(
      nodeHandler({ signingSecret: SECRET }, (incoming) => {
        if (fail) throw new Error("boom");
        received.push(incoming);
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const ok = await fetch(url, { method: "POST", headers: signedHeaders(), body });
      assert.equal(ok.status, 200);
      assert.equal(received.length, 1);
      const bad = await fetch(url, { method: "POST", headers: { ...signedHeaders(), "x-hub-signature": `v1=${"0".repeat(64)}` }, body });
      assert.equal(bad.status, 401);
      fail = true;
      const original = console.error;
      console.error = () => undefined;
      const crashed = await fetch(url, { method: "POST", headers: signedHeaders(), body });
      console.error = original;
      assert.equal(crashed.status, 500);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fetch handler: verifies a Request and answers a Response", async () => {
    const received: HubEvent[] = [];
    const handle = fetchHandler({ signingSecret: SECRET }, (incoming) => void received.push(incoming));
    const ok = await handle(new Request("http://app.test/hook", { method: "POST", headers: signedHeaders(), body }));
    assert.equal(ok.status, 200);
    const bad = await handle(new Request("http://app.test/hook", { method: "POST", headers: signedHeaders(), body: `${body} ` }));
    assert.equal(bad.status, 401);
    assert.equal(received.length, 1);
  });
});

describe("client", () => {
  it("maps typed options to Bot API parameters and surfaces hub errors", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      if (url.endsWith("/sendPhoto")) return Response.json({ ok: false, error_code: 429, description: "slow down", parameters: { retry_after: 3 } }, { status: 429 });
      return Response.json({ ok: true, result: { message_id: 1, chat: { id: 5, type: "private" }, date: 0 } });
    }) as typeof fetch;
    const hub = createTelegramHub({ url: "http://hub.test/", appKey: "thk_x", bot: "ops", fetch: fakeFetch });
    await hub.send({ chatId: 5, text: "hi", parseMode: "HTML", buttons: [[{ text: "Go", data: "rv:1" }, { text: "Docs", url: "https://example.com" }]] });
    assert.equal(requests[0]!.url, "http://hub.test/v1/bots/ops/sendMessage");
    assert.equal((requests[0]!.init.headers as Record<string, string>).authorization, "Bearer thk_x");
    assert.deepEqual(JSON.parse(requests[0]!.init.body as string), {
      chat_id: 5,
      text: "hi",
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "Go", callback_data: "rv:1" }, { text: "Docs", url: "https://example.com" }]] },
    });
    await assert.rejects(hub.sendPhoto({ chatId: 5, file: "https://example.com/a.png" }), (error: { status: number; retryAfter: number }) => error.status === 429 && error.retryAfter === 3);
    await hub.ask({ chatId: 5, text: "Ok?", options: ["Yes", { label: "No", value: "n" }], bot: "alerts" });
    assert.equal(requests.at(-1)!.url, "http://hub.test/v1/bots/alerts/prompts");
    assert.deepEqual(JSON.parse(requests.at(-1)!.init.body as string), { chatId: 5, text: "Ok?", options: [{ label: "Yes" }, { label: "No", value: "n" }], mode: "once" });
  });
});

describe("client parse modes", () => {
  it("passes the legacy Markdown parse mode to messages and prompts", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return Response.json({ ok: true, result: { message_id: 1, chat: { id: 5, type: "private" }, date: 0 } });
    }) as typeof fetch;
    const hub = createTelegramHub({ url: "http://hub.test", appKey: "thk_x", bot: "ops", fetch: fakeFetch });
    await hub.send({ chatId: 5, text: "*bold*", parseMode: "Markdown" });
    await hub.ask({ chatId: 5, text: "*Ok?*", parseMode: "Markdown", options: ["Yes"] });
    await hub.updatePrompt("p1", { text: "*Still ok?*", parseMode: "Markdown" });
    await hub.closePrompt("p1", { text: "*Done*", parseMode: "Markdown" });
    assert.deepEqual(
      bodies.map((body) => body.parse_mode ?? body.parseMode),
      ["Markdown", "Markdown", "Markdown", "Markdown"],
    );
  });
});

describe("client timeouts", () => {
  it("waits longer for a call that sends a file than for other calls", async () => {
    const slowFetch = ((_url: string, init: RequestInit) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ ok: true, result: { message_id: 1, chat: { id: 5, type: "private" }, date: 0 } })), 50);
        init.signal!.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      })) as typeof fetch;
    const hub = createTelegramHub({ url: "http://hub.test", appKey: "thk_x", bot: "ops", timeoutMs: 20, fetch: slowFetch });
    await assert.rejects(hub.send({ chatId: 5, text: "hi" }), { name: "TimeoutError" });
    assert.equal((await hub.sendVideo({ chatId: 5, file: "https://example.com/a.mp4" })).message_id, 1);
    assert.equal((await hub.sendPhoto({ chatId: 5, file: { data: new Uint8Array([1]), filename: "a.png" } })).message_id, 1);
    assert.deepEqual(await hub.call("sendAudio", { chat_id: 5, audio: "https://example.com/a.mp3" }), { message_id: 1, chat: { id: 5, type: "private" }, date: 0 });
  });
});

describe("client group targets", () => {
  it("sends a group key instead of chat_id, for messages, files, edits, deletions and prompts", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return Response.json({ ok: true, result: { message_id: 1, chat: { id: -100, type: "supergroup" }, date: 0 } });
    }) as typeof fetch;
    const hub = createTelegramHub({ url: "http://hub.test", appKey: "thk_x", bot: "ops", fetch: fakeFetch });
    await hub.send({ group: "client", text: "hi" });
    await hub.sendDocument({ group: "client", file: "https://example.com/a.pdf" });
    await hub.edit({ group: "client", messageId: 1, text: "edited" });
    await hub.deleteMessage({ group: "client", messageId: 1 });
    await hub.ask({ group: "client", text: "Ok?", options: ["Yes"] });
    assert.deepEqual(bodies, [
      { group: "client", text: "hi" },
      { group: "client", document: "https://example.com/a.pdf" },
      { group: "client", message_id: 1, text: "edited" },
      { group: "client", message_id: 1 },
      { group: "client", text: "Ok?", options: [{ label: "Yes" }], mode: "once" },
    ]);
    // @ts-expect-error a call names a chat id or a group, not both
    void (() => hub.send({ chatId: -100, group: "client", text: "hi" }));
  });
});

describe("client alerts", () => {
  it("posts { text, key? } to /v1/alerts without needing a bot, and returns the hub's result", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return Response.json({ ok: true, result: { sent: requests.length === 1 } });
    }) as typeof fetch;
    const hub = createTelegramHub({ url: "http://hub.test/", appKey: "thk_x", fetch: fakeFetch });
    assert.deepEqual(await hub.alert({ text: "Disk almost full", key: "disk:db-1" }), { sent: true });
    assert.deepEqual(await hub.alert({ text: "Disk almost full" }), { sent: false });
    assert.deepEqual(
      requests.map(({ url, init }) => [url, init.method, (init.headers as Record<string, string>).authorization, JSON.parse(init.body as string)]),
      [
        ["http://hub.test/v1/alerts", "POST", "Bearer thk_x", { text: "Disk almost full", key: "disk:db-1" }],
        ["http://hub.test/v1/alerts", "POST", "Bearer thk_x", { text: "Disk almost full" }],
      ],
    );
  });
});

describe("formatting helpers", () => {
  it("escapes HTML and MarkdownV2 special characters in one pass", () => {
    assert.equal(escapeHtml(`<b>"A&B"</b>`), "&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;");
    assert.equal(escapeHtml("&amp;"), "&amp;amp;");
    assert.equal(escapeMarkdownV2("1.5 * (x_y) - [a]! \\"), "1\\.5 \\* \\(x\\_y\\) \\- \\[a\\]\\! \\\\");
    assert.equal(escapeMarkdownV2Code("a`b\\c"), "a\\`b\\\\c");
  });
});

describe("idempotency helper", () => {
  it("runs a handler once per key and releases the claim when it fails", async () => {
    const store = memoryIdempotencyStore();
    let runs = 0;
    assert.deepEqual(await runOnce(store, "ops:1", () => ++runs), { ran: true, result: 1 });
    assert.deepEqual(await runOnce(store, "ops:1", () => ++runs), { ran: false });
    await assert.rejects(runOnce(store, "ops:2", () => Promise.reject(new Error("db down"))));
    assert.deepEqual(await runOnce(store, "ops:2", () => ++runs), { ran: true, result: 2 });
  });
});

describe("packaging", () => {
  it("the built SDK loads from CommonJS through require()", () => {
    const dist = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const output = execFileSync(process.execPath, ["-e", `console.log(typeof require(${JSON.stringify(dist)}).createTelegramHub)`], { encoding: "utf8" });
    assert.equal(output.trim(), "function");
  });
});

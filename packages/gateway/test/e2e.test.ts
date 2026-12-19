// End-to-end: fake Bot API server <-> gateway <-> app using the SDK (client and receiver). No network.
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, beforeEach, describe, it } from "node:test";
import { createTelegramHub, HubApiError, nodeHandler, type AnswerEvent, type HubEvent, type TelegramHub } from "@adilnouiri/telegram-hub-sdk";
import { MAX_BODY_BYTES, MAX_UPLOAD_BYTES } from "../src/http.ts";
import {
  ADMIN_KEY,
  APP_KEY,
  baseConfig,
  BOT_TOKEN,
  callbackUpdate,
  ENV,
  FLOOD_CHAT,
  GROUP,
  MEMBER,
  memberUpdate,
  messageUpdate,
  OTHER_APP_KEY,
  OWNER,
  SIGNING_SECRET,
  STRANGER,
  startFakeTelegram,
  startHub,
  type FakeTelegram,
  type TestHub,
} from "./helpers.ts";

async function startSdkApp() {
  const events: HubEvent[] = [];
  const server: Server = createServer(nodeHandler({ signingSecret: SIGNING_SECRET }, (event) => void events.push(event)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, events, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("end to end", () => {
  let telegram: FakeTelegram;
  let app: Awaited<ReturnType<typeof startSdkApp>>;
  let hub: TestHub;
  let sdk: TelegramHub;

  before(async () => {
    telegram = await startFakeTelegram();
    app = await startSdkApp();
    const config = baseConfig(app.url, { alerts: { bot: "ops", chatId: OWNER } });
    hub = await startHub(telegram, config);
    sdk = createTelegramHub({ url: hub.url, appKey: APP_KEY, bot: "ops" });
  });
  after(async () => {
    await hub.close();
    await app.close();
    await telegram.close();
  });
  beforeEach(() => {
    app.events.length = 0;
    telegram.calls.length = 0;
  });

  async function deliver(update: Parameters<TestHub["webhook"]>[0]) {
    const response = await hub.webhook(update);
    assert.equal(response.status, 200);
    await hub.drain();
  }

  async function pressAndDrain(data: string, options: Parameters<typeof callbackUpdate>[1]) {
    await deliver(callbackUpdate(data, options));
  }

  it("rejects webhook calls with a missing or wrong secret token", async () => {
    assert.equal((await hub.webhook(messageUpdate("x"), null)).status, 401);
    assert.equal((await hub.webhook(messageUpdate("x"), "wrong")).status, 401);
    await hub.drain();
    assert.equal(app.events.length, 0);
  });

  it("answers 404 to a path with malformed percent-encoding and keeps serving", async () => {
    for (const method of ["GET", "POST"]) {
      const response = await fetch(`${hub.url}/telegram/%ZZ/webhook`, { method, signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 404);
    }
    assert.equal((await fetch(`${hub.url}/healthz`, { signal: AbortSignal.timeout(5_000) })).status, 200);
  });

  it("delivers a command as a typed event and lets the app reply through the SDK", async () => {
    await deliver(messageUpdate("/status@hub_test_bot now"));
    const event = app.events[0]!;
    assert.equal(event.type, "command");
    assert.equal(event.type === "command" && event.command, "status");
    assert.equal(event.type === "command" && event.args, "now");
    assert.match(event.id, /^ops:\d+$/);

    const sent = await sdk.send({ chatId: OWNER, text: "OK", silent: true, threadId: 5, replyToMessageId: 3 });
    assert.equal(typeof sent.message_id, "number");
    const call = telegram.callsTo("sendMessage")[0]!;
    assert.equal(call.token, BOT_TOKEN, "the hub uses the bot token; the app never sees it");
    assert.deepEqual(call.params, { chat_id: OWNER, text: "OK", disable_notification: true, message_thread_id: 5, reply_parameters: { message_id: 3 } });
  });

  it("drops duplicate update ids", async () => {
    const update = messageUpdate("once");
    await deliver(update);
    await deliver(update);
    assert.equal(app.events.length, 1);
  });

  it("acknowledges an update it cannot process, records the failure and drops its redelivery", async () => {
    const update = memberUpdate(OWNER, "kicked");
    delete (update.my_chat_member as { new_chat_member?: unknown }).new_chat_member;
    const counters = async () => (await hub.api("GET", "/admin/metrics", undefined, ADMIN_KEY)).body.result.counters as Record<string, number>;
    const before = await counters();

    assert.equal((await hub.webhook(update)).status, 200);
    assert.equal((await hub.webhook(update)).status, 200, "the redelivery is acknowledged too");
    await hub.drain();
    assert.equal(app.events.length, 0);

    const after = await counters();
    assert.equal(after.updatesReceived! - before.updatesReceived!, 2);
    assert.equal(after.updatesDuplicate! - before.updatesDuplicate!, 1, "the redelivery is dropped as a duplicate");
    const metrics = await hub.api("GET", "/admin/metrics", undefined, ADMIN_KEY);
    assert.match(metrics.body.result.bots.ops.lastError.message, new RegExp(`^update ${update.update_id}: .+`));
    assert.ok(hub.logs.some((line) => line.includes('"level":"error"') && line.includes(`"update":${update.update_id}`)));
  });

  it("raises an alert for an update it cannot process", async () => {
    const alerting = await startHub(telegram, baseConfig(app.url, { alerts: { bot: "ops", chatId: OWNER } }));
    try {
      const update = memberUpdate(OWNER, "kicked");
      delete (update.my_chat_member as { new_chat_member?: unknown }).new_chat_member;
      assert.equal((await alerting.webhook(update)).status, 200);
      await alerting.drain();
      const alerts = telegram.callsTo("sendMessage");
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]!.params.chat_id, OWNER);
      assert.match(String(alerts[0]!.params.text), new RegExp(`^\\[telegram-hub\\] bot ops: update ${update.update_id} was dropped after a processing error: .+`));
    } finally {
      await alerting.close();
    }
  });

  it("drops updates from chats outside the access list", async () => {
    await deliver(messageUpdate("intruder", { chatId: STRANGER }));
    assert.equal(app.events.length, 0);
    assert.ok(hub.logs.some((line) => line.includes('"reason":"unauthorized"') && line.includes('"level":"debug"')));
  });

  it("fans member updates out to every app of the route", async () => {
    await deliver(memberUpdate(OWNER, "kicked"));
    assert.equal(app.events.length, 2, "ops and other share the app server");
    assert.ok(app.events.every((event) => event.type === "member" && event.newStatus === "kicked" && event.scope === "bot"));
  });

  it("refuses empty or whitespace-only text and captions with a 400", async () => {
    await assert.rejects(sdk.send({ chatId: OWNER, text: "  \n " }), (error: HubApiError) => error.status === 400 && /text must be a non-empty string/.test(error.description));
    await assert.rejects(sdk.sendPhoto({ chatId: OWNER, file: "https://example.com/a.png", caption: " " }), (error: HubApiError) => error.status === 400);
    await assert.rejects(sdk.ask({ chatId: OWNER, text: "", options: ["a"] }), (error: HubApiError) => error.status === 400);
    assert.equal(telegram.calls.length, 0);
  });

  it("enforces callback prefixes, the 64-byte callback_data limit, the method allow-list, chats and bots", async () => {
    await assert.rejects(sdk.send({ chatId: OWNER, text: "x", buttons: [[{ text: "b", data: "zz:1" }]] }), (error: HubApiError) => error.status === 400 && /callback prefix/.test(error.description));
    await assert.rejects(sdk.send({ chatId: OWNER, text: "x", buttons: [[{ text: "b", data: `rv:${"x".repeat(62)}` }]] }), (error: HubApiError) => /64 bytes/.test(error.description));
    await sdk.send({ chatId: OWNER, text: "x", buttons: [[{ text: "Approve", data: "rv:approve:1" }]] });
    await assert.rejects(sdk.call("setWebhook", { url: "https://evil.example" }), (error: HubApiError) => error.status === 403);
    await assert.rejects(sdk.call("getUpdates", {}), (error: HubApiError) => error.status === 403);
    await assert.rejects(sdk.send({ chatId: STRANGER, text: "x" }), (error: HubApiError) => error.status === 403);
    await assert.rejects(sdk.send({ chatId: OWNER, text: "x", bot: "nope" }), (error: HubApiError) => error.status === 404);
    const bad = createTelegramHub({ url: hub.url, appKey: "thk_wrong", bot: "ops" });
    await assert.rejects(bad.send({ chatId: OWNER, text: "x" }), (error: HubApiError) => error.status === 401);
  });

  it("accepts a chat id given as a decimal string, and still refuses usernames and chats outside the access list", async () => {
    await sdk.send({ chatId: String(GROUP), text: "chat id read from an environment variable" });
    assert.equal(telegram.callsTo("sendMessage")[0]!.params.chat_id, GROUP, "Telegram receives the number");
    const prompt = await sdk.ask({ chatId: String(OWNER), text: "Ok?", options: ["Yes"] });
    assert.equal(prompt.chatId, OWNER);
    assert.equal(telegram.callsTo("sendMessage")[1]!.params.chat_id, OWNER);
    const started = await sdk.broadcast({ chatIds: [String(MEMBER)], params: { text: "Maintenance at 23:30" } });
    await hub.drain();
    assert.deepEqual((await sdk.getBroadcast(started.broadcastId)).results.map((result) => [result.chatId, result.status]), [[MEMBER, "sent"]]);
    assert.equal(telegram.callsTo("sendMessage")[2]!.params.chat_id, MEMBER);

    for (const chatId of ["@some_channel", "12abc", String(STRANGER)]) {
      await assert.rejects(sdk.send({ chatId, text: "x" }), (error: HubApiError) => error.status === 403);
      await assert.rejects(sdk.ask({ chatId, text: "x", options: ["Yes"] }), (error: HubApiError) => error.status === 403);
    }
    assert.equal(telegram.callsTo("sendMessage").length, 3, "nothing refused reached Telegram");
  });

  it("refuses a forward, a copy or a quoted reply whose source chat is outside the access list, as it refuses a send there", async () => {
    const refused = (call: Promise<unknown>) => assert.rejects(call, (error: HubApiError) => error.status === 403 && /access list/.test(error.description));
    await refused(sdk.call("forwardMessage", { chat_id: OWNER, from_chat_id: STRANGER, message_id: 5 }));
    await refused(sdk.call("copyMessage", { chat_id: OWNER, from_chat_id: String(STRANGER), message_id: 5 }));
    await refused(sdk.call("forwardMessage", { chat_id: OWNER, from_chat_id: "@some_channel", message_id: 5 }));
    await refused(sdk.send({ chatId: OWNER, text: "quote", extra: { reply_parameters: { message_id: 5, chat_id: STRANGER } } }));
    await refused(sdk.sendDocument({ chatId: OWNER, file: { data: Buffer.from("x"), filename: "x.txt" }, extra: { reply_parameters: { message_id: 5, chat_id: STRANGER } } }));
    await refused(sdk.broadcast({ chatIds: [OWNER], method: "copyMessage", params: { from_chat_id: STRANGER, message_id: 5 } }));
    assert.equal(telegram.calls.length, 0, "nothing refused reached Telegram");

    await sdk.call("forwardMessage", { chat_id: OWNER, from_chat_id: String(GROUP), message_id: 5 });
    assert.equal(telegram.callsTo("forwardMessage")[0]!.params.from_chat_id, GROUP, "Telegram receives the number");
    await sdk.send({ chatId: OWNER, text: "quote", extra: { reply_parameters: { message_id: 5, chat_id: GROUP } } });
    assert.deepEqual(telegram.callsTo("sendMessage")[0]!.params.reply_parameters, { message_id: 5, chat_id: GROUP });
  });

  it("routes an app's own button presses to it by callback prefix", async () => {
    await pressAndDrain("rv:approve:1", {});
    const event = app.events[0]!;
    assert.equal(event.type, "callback");
    assert.equal(event.type === "callback" && event.data, "rv:approve:1");
    await sdk.answer({ callbackQueryId: event.type === "callback" ? event.callbackQueryId : "", text: "Noted" });
    assert.equal(telegram.callsTo("answerCallbackQuery").length, 1);
  });

  it("routes a reply to an app's message back to that app", async () => {
    const other = createTelegramHub({ url: hub.url, appKey: OTHER_APP_KEY, bot: "ops" });
    const sent = await other.send({ chatId: OWNER, text: "Reply to me" });
    await deliver(messageUpdate("my reply", { replyTo: sent.message_id }));
    assert.equal(app.events.length, 1);
    const event = app.events[0]!;
    assert.equal(event.type === "message" && event.replyToMessageId, sent.message_id);
  });

  it("routes a command that replies to an app's message by the routes, with replyToMessageId only for the app that sent it", async () => {
    const sent = await sdk.send({ chatId: OWNER, text: "Reply with a command" });
    await deliver(messageUpdate("/status", { replyTo: sent.message_id }));
    assert.equal(app.events.length, 1);
    const own = app.events[0]!;
    assert.equal(own.type, "command");
    assert.equal(own.type === "command" && own.replyToMessageId, sent.message_id);

    const other = createTelegramHub({ url: hub.url, appKey: OTHER_APP_KEY, bot: "ops" });
    const fromOther = await other.send({ chatId: OWNER, text: "Sent by the other app" });
    await deliver(messageUpdate("/status", { replyTo: fromOther.message_id }));
    assert.equal(app.events.length, 2, "the /status route still decides: one delivery, to ops");
    const routed = app.events[1]!;
    assert.equal(routed.type, "command");
    assert.equal(routed.type === "command" && routed.replyToMessageId, undefined, "ops did not send the message the command replies to");
  });

  it("splits plain text above 4096 characters and keeps the keyboard on the last part", async () => {
    const text = `${"a".repeat(4000)}\n${"b".repeat(4000)}\n${"c".repeat(100)}`;
    const last = await sdk.send({ chatId: OWNER, text, buttons: [[{ text: "ok", data: "rv:1" }]] });
    const calls = telegram.callsTo("sendMessage");
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => (call.params.text as string).length <= 4096));
    assert.equal(calls.map((call) => call.params.text).join("\n"), text);
    assert.ok(calls[2]!.params.reply_markup !== undefined && calls[0]!.params.reply_markup === undefined);
    assert.equal(last.text, calls[2]!.params.text, "the SDK returns the last part");
  });

  it("retries once after a Telegram 429 within the wait budget", async () => {
    telegram.failNext("sendMessage", { error_code: 429, description: "Too Many Requests: retry after 1", retry_after: 1 });
    const started = Date.now();
    await sdk.send({ chatId: MEMBER, text: "after flood wait" });
    assert.ok(Date.now() - started >= 900);
    assert.equal(telegram.callsTo("sendMessage").length, 2);
  });

  it("returns 429 with retry_after when Telegram asks for a wait beyond the budget", async () => {
    telegram.failNext("sendMessage", { error_code: 429, description: "Too Many Requests: retry after 120", retry_after: 120 });
    await assert.rejects(sdk.send({ chatId: FLOOD_CHAT, text: "flood" }), (error: HubApiError) => error.status === 429 && error.retryAfter === 120);
  });

  it("ask: one-shot buttons, answer event, callback answered, message edited, second tap refused", async () => {
    const prompt = await sdk.ask({ chatId: OWNER, text: "Deploy?", options: ["Yes", { label: "No", value: "no" }], metadata: { build: 7 } });
    const sent = telegram.callsTo("sendMessage").at(-1)!;
    const keyboard = (sent.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    assert.deepEqual(keyboard.map((row) => row[0]!.text), ["Yes", "No"]);
    assert.ok(keyboard.every((row) => Buffer.byteLength(row[0]!.callback_data) <= 64));

    const data = keyboard[1]![0]!.callback_data;
    await pressAndDrain(data, { messageId: prompt.messageId, text: "Deploy?" });
    await pressAndDrain(data, { messageId: prompt.messageId, text: "Deploy?" });
    const answers = app.events.filter((event): event is AnswerEvent => event.type === "answer");
    assert.equal(answers.length, 1, "a double tap produces a single answer");
    assert.deepEqual(answers[0]!.option, { index: 1, label: "No", value: "no", terminal: true });
    assert.equal(answers[0]!.closed, true);
    assert.deepEqual(answers[0]!.metadata, { build: 7 });

    const callbackAnswers = telegram.callsTo("answerCallbackQuery").map((call) => call.params.text);
    assert.deepEqual(callbackAnswers, ["No", "Already handled."]);
    const edit = telegram.callsTo("editMessageText")[0]!;
    assert.equal(edit.params.text, "Deploy?\n\n→ No (Alice)");
    assert.deepEqual(edit.params.reply_markup, { inline_keyboard: [] });
    assert.equal((await sdk.getPrompt(prompt.promptId)).status, "closed");
  });

  it("ignores a redelivered callback query id even under a new update id", async () => {
    const prompt = await sdk.prompt({ chatId: OWNER, text: "Pick", mode: "persistent", options: [{ label: "A" }] });
    const data = `h:${prompt.promptId}:1:0`;
    await pressAndDrain(data, { messageId: prompt.messageId, callbackId: "same-callback" });
    await pressAndDrain(data, { messageId: prompt.messageId, callbackId: "same-callback" });
    assert.equal(app.events.length, 1);
  });

  it("persistent action message: multi-step edits, stale buttons refused, role-gated terminal action fires once", async () => {
    const prompt = await sdk.prompt({
      chatId: GROUP,
      text: "Batch 42",
      mode: "persistent",
      options: [
        [{ label: "Pick contact", value: "pick" }, { label: "Reset CC", value: "reset" }],
        [{ label: "Post", value: "post", terminal: true, role: "admin" }, { label: "Reject", value: "reject", terminal: true }],
      ],
    });
    const press = (index: number, version: number, userId: number) =>
      pressAndDrain(`h:${prompt.promptId}:${version}:${index}`, { chatId: GROUP, userId, messageId: prompt.messageId, text: "Batch 42" });

    await press(0, 1, MEMBER);
    assert.equal(app.events.length, 1);
    const pick = app.events[0] as AnswerEvent;
    assert.equal(pick.option?.value, "pick");
    assert.equal(pick.closed, false);

    // The app reacts by editing the text and replacing the buttons (new version).
    const updated = await sdk.updatePrompt(prompt.promptId, {
      text: "Batch 42\nCC: @someone",
      options: [[{ label: "Reset CC", value: "reset" }], [{ label: "Post", value: "post", terminal: true, role: "admin" }]],
    });
    assert.equal(updated.status, "open");
    await press(0, 1, MEMBER);
    assert.equal(telegram.callsTo("answerCallbackQuery").at(-1)!.params.text, "This message has changed, please try again.");
    assert.equal(app.events.length, 1);

    await press(1, 2, MEMBER);
    assert.equal(telegram.callsTo("answerCallbackQuery").at(-1)!.params.text, "Action not allowed.");
    assert.equal(app.events.length, 1, "a member without the admin role cannot post");

    await Promise.all([press(1, 2, OWNER), press(1, 2, OWNER)]);
    const posts = app.events.filter((event) => event.type === "answer" && event.option?.value === "post");
    assert.equal(posts.length, 1, "the billing-critical click is delivered once");
    assert.equal((await sdk.getPrompt(prompt.promptId)).status, "closed");
    await assert.rejects(sdk.updatePrompt(prompt.promptId, { text: "late" }), (error: HubApiError) => error.status === 409);
  });

  it("closePrompt removes the buttons and later presses are refused", async () => {
    const prompt = await sdk.prompt({ chatId: OWNER, text: "Q", mode: "persistent", options: [{ label: "A" }] });
    await sdk.closePrompt(prompt.promptId, { text: "Done" });
    assert.deepEqual(telegram.callsTo("editMessageText").at(-1)!.params, { chat_id: OWNER, message_id: prompt.messageId, text: "Done", reply_markup: { inline_keyboard: [] } });
    await pressAndDrain(`h:${prompt.promptId}:1:0`, { messageId: prompt.messageId });
    assert.equal(app.events.length, 0);
  });

  it("an expired prompt answers 'expired' and produces no event", async () => {
    const prompt = await sdk.ask({ chatId: OWNER, text: "Quick?", options: ["Yes"], ttlSeconds: 0.05 });
    await sleep(80);
    await pressAndDrain(`h:${prompt.promptId}:1:0`, { messageId: prompt.messageId });
    assert.equal(app.events.length, 0);
    assert.equal(telegram.callsTo("answerCallbackQuery").at(-1)!.params.text, "This question has expired.");
  });

  it("refuses a prompt button press whose callback query has no sender", async () => {
    const prompt = await sdk.ask({ chatId: OWNER, text: "Confirm?", options: ["Yes"] });
    const update = callbackUpdate(`h:${prompt.promptId}:1:0`, { messageId: prompt.messageId });
    delete (update.callback_query as { from?: unknown }).from;
    await deliver(update);
    assert.equal(app.events.length, 0);
    assert.equal(telegram.callsTo("answerCallbackQuery").at(-1)!.params.text, "Action not allowed.");
    assert.equal((await sdk.getPrompt(prompt.promptId)).status, "open");
  });

  it("askText: ForceReply, then the reply arrives as a text answer tied to the prompt", async () => {
    const prompt = await sdk.askText({ chatId: OWNER, text: "Contact name?", placeholder: "@name" });
    assert.deepEqual(telegram.callsTo("sendMessage").at(-1)!.params.reply_markup, { force_reply: true, input_field_placeholder: "@name" });
    await deliver(messageUpdate("@someone", { replyTo: prompt.messageId }));
    const answer = app.events[0] as AnswerEvent;
    assert.equal(answer.type, "answer");
    assert.equal(answer.kind, "text");
    assert.equal(answer.text, "@someone");
    assert.equal(answer.promptId, prompt.promptId);
    // The prompt is closed: a second reply is an ordinary reply to the app's message.
    await deliver(messageUpdate("again", { replyTo: prompt.messageId }));
    assert.equal(app.events[1]!.type, "message");
  });

  it("delivers file metadata and serves the download through the hub", async () => {
    await deliver(messageUpdate("", { extra: { text: undefined, caption: "invoice", document: { file_id: "F1", file_unique_id: "U1", file_size: 11, file_name: "a.pdf", mime_type: "application/pdf" } } }));
    const event = app.events[0]!;
    assert.equal(event.type, "message");
    assert.deepEqual(event.type === "message" && event.files, [{ kind: "document", fileId: "F1", fileUniqueId: "U1", fileSize: 11, fileName: "a.pdf", mimeType: "application/pdf" }]);
    const bytes = await sdk.downloadFile("F1");
    assert.equal(Buffer.from(bytes).toString(), "hello-file!");
  });

  it("uploads a local file as multipart/form-data with the checks of the JSON path, and records the sent message", async () => {
    const bytes = Buffer.concat([Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a]), Buffer.from("fake video content")]);
    const sent = await sdk.sendVideo({
      chatId: OWNER,
      file: { data: bytes, filename: "clip.mp4" },
      caption: "Clip of the day",
      silent: true,
      buttons: [[{ text: "Approve", data: "rv:ok:1" }]],
    });
    const call = telegram.callsTo("sendVideo")[0]!;
    assert.equal(call.token, BOT_TOKEN);
    assert.deepEqual(call.files, { video: { name: "clip.mp4", bytes } });
    const { reply_markup: markup, ...fields } = call.params;
    assert.deepEqual(fields, { chat_id: String(OWNER), caption: "Clip of the day", disable_notification: "true" });
    assert.deepEqual(JSON.parse(markup as string), { inline_keyboard: [[{ text: "Approve", callback_data: "rv:ok:1" }]] });

    await deliver(messageUpdate("nice clip", { replyTo: sent.message_id }));
    const reply = app.events[0]!;
    assert.equal(reply.type === "message" && reply.replyToMessageId, sent.message_id, "the uploaded message is recorded as sent by the app");

    const file = { data: bytes, filename: "clip.mp4" };
    const refused = (send: Promise<unknown>, status: number) => assert.rejects(send, (error: HubApiError) => error.status === status);
    await refused(sdk.sendVideo({ chatId: OWNER, file, caption: " " }), 400);
    await refused(sdk.sendVideo({ chatId: OWNER, file, buttons: [[{ text: "b", data: "zz:1" }]] }), 400);
    await refused(sdk.sendVideo({ chatId: STRANGER, file }), 403);
    assert.equal(telegram.callsTo("sendVideo").length, 1, "nothing refused reached Telegram");
  });

  it("accepts a multipart body above the JSON limit on upload methods only, and refuses one declared above the upload limit", async () => {
    const large = Buffer.alloc(MAX_BODY_BYTES + 1024, 7);
    await sdk.sendDocument({ chatId: OWNER, file: { data: large, filename: "large.bin" } });
    assert.ok(telegram.callsTo("sendDocument")[0]!.files!.document!.bytes.equals(large));

    const json = await hub.api("POST", "/v1/bots/ops/sendDocument", { chat_id: OWNER, document: "x".repeat(MAX_BODY_BYTES) });
    assert.equal(json.status, 413, "a JSON body keeps the 1 MB limit");

    const form = new FormData();
    form.append("chat_id", String(OWNER));
    form.append("text", "hello");
    const notUpload = await fetch(`${hub.url}/v1/bots/ops/sendMessage`, { method: "POST", headers: { authorization: `Bearer ${APP_KEY}` }, body: form });
    assert.equal(notUpload.status, 400, "sendMessage takes JSON only");

    const declaredTooLarge = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${hub.url}/v1/bots/ops/sendVideo`, {
        method: "POST",
        headers: { authorization: `Bearer ${APP_KEY}`, "content-type": "multipart/form-data; boundary=x", "content-length": String(MAX_UPLOAD_BYTES + 1) },
      });
      request.on("error", reject);
      request.on("response", (response) => {
        response.on("error", reject);
        response.resume();
        response.on("end", () => {
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
      });
      request.flushHeaders();
    });
    assert.equal(declaredTooLarge, 413, "refused from the declared length, before the body is read");
    assert.equal(telegram.calls.length, 1, "only the first upload reached Telegram");
  });

  it("answers 504 when Telegram received a send but its answer was lost, and 502 for Telegram's own server error", async () => {
    const file = { data: Buffer.from("fake video content"), filename: "clip.mp4" };
    const sends: [string, () => Promise<unknown>][] = [
      ["sendMessage", () => sdk.send({ chatId: OWNER, text: "hello" })],
      ["sendPhoto", () => sdk.sendPhoto({ chatId: OWNER, file })],
      ["sendVideo", () => sdk.sendVideo({ chatId: OWNER, file })],
    ];
    for (const [method, send] of sends) {
      telegram.dropNext(method);
      await assert.rejects(send(), (error: HubApiError) => error.status === 504 && error.description.startsWith(`${method}: network error`));
      assert.equal(telegram.callsTo(method).length, 1, "the call reached Telegram, once");
      telegram.failNext(method, { error_code: 500, description: "Internal Server Error" });
      await assert.rejects(send(), (error: HubApiError) => error.status === 502);
    }
  });

  it("broadcasts through the queue with per-chat results", async () => {
    telegram.failNext("sendMessage", { error_code: 403, description: "Forbidden: bot was blocked by the user" });
    const started = await sdk.broadcast({ chatIds: [OWNER, MEMBER], params: { text: "Maintenance at 22:00" } });
    assert.equal(started.pending, 2);
    await hub.drain();
    const status = await sdk.getBroadcast(started.broadcastId);
    assert.equal(status.sent, 1);
    assert.equal(status.failed, 1);
    assert.ok(status.results.some((result) => result.status === "failed" && /blocked/.test(result.error ?? "")));
    assert.ok(status.results.some((result) => result.status === "sent" && typeof result.messageId === "number"));
  });

  it("dead letters raise an alert in the alert chat, and metrics report them", async () => {
    const failingConfig = baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } });
    const failing = await startHub(telegram, failingConfig, ENV);
    try {
      await failing.webhook(messageUpdate("nobody listens"));
      await failing.drain();
      const alert = telegram.callsTo("sendMessage").find((call) => String(call.params.text).startsWith("[telegram-hub]"));
      assert.ok(alert, "alert message sent");
      assert.equal(alert.params.chat_id, OWNER);
      const metrics = await failing.api("GET", "/admin/metrics", undefined, ADMIN_KEY);
      assert.equal(metrics.body.result.queue.deliver.dead, 1);
      assert.equal(metrics.body.result.counters.alertsSent, 1);
    } finally {
      await failing.close();
    }
  });

  it("a send that Telegram refuses for good raises an alert, and a refused alert raises none", async () => {
    const alerting = await startHub(telegram, baseConfig(app.url, { alerts: { bot: "ops", chatId: OWNER } }));
    const client = createTelegramHub({ url: alerting.url, appKey: APP_KEY, bot: "ops" });
    try {
      telegram.failNext("sendMessage", { error_code: 400, description: "Bad Request: chat not found" }, { error_code: 403, description: "Forbidden: bot was kicked from the group chat" });
      await client.broadcast({ chatIds: [MEMBER], params: { text: "Maintenance at 23:00" } });
      await alerting.drain();
      const sends = telegram.callsTo("sendMessage");
      assert.equal(sends.length, 2, "the broadcast, then one alert, and no alert about the alert");
      assert.equal(sends[1]!.params.chat_id, OWNER);
      assert.match(String(sends[1]!.params.text), /^\[telegram-hub\] send job \d+ for app "ops" failed: Bad Request: chat not found$/);
      assert.ok(alerting.logs.some((line) => line.includes('"app":"_hub"') && line.includes("bot was kicked from the group chat")));
    } finally {
      await alerting.close();
    }
  });

  it("never logs tokens, keys or message text", () => {
    const all = hub.logs.join("\n");
    assert.ok(!all.includes(BOT_TOKEN));
    assert.ok(!all.includes(APP_KEY));
    assert.ok(!all.includes("Maintenance at 22:00"));
  });
});

describe("polling transport", () => {
  it("consumes getUpdates as the single poller and delivers events", async () => {
    const telegram = await startFakeTelegram();
    const app = await startSdkApp();
    const config = baseConfig(app.url);
    delete (config as { publicUrl?: string }).publicUrl;
    const hub = await startHub(telegram, config);
    try {
      const update = messageUpdate("/status");
      telegram.pendingUpdates.push(update);
      await hub.hub.start();
      for (let i = 0; i < 100 && app.events.length === 0; i++) {
        await hub.drain();
        await sleep(20);
      }
      assert.equal(app.events.length, 1);
      assert.equal(telegram.callsTo("deleteWebhook").length, 1, "webhook removed before polling");
      assert.deepEqual(telegram.callsTo("setMyCommands")[0]!.params, { commands: [{ command: "status", description: "Service status" }] });
      const later = telegram.callsTo("getUpdates").at(-1)!;
      assert.equal(later.params.offset, update.update_id + 1);
    } finally {
      await hub.close();
      await app.close();
      await telegram.close();
    }
  });
});

describe("bot status for apps", () => {
  it("reports the transport, the webhook state without secrets, and the last update and delivery", async () => {
    const telegram = await startFakeTelegram();
    const app = await startSdkApp();
    const hub = await startHub(telegram, baseConfig(app.url));
    try {
      const ops = createTelegramHub({ url: hub.url, appKey: APP_KEY, bot: "ops" });
      const other = createTelegramHub({ url: hub.url, appKey: OTHER_APP_KEY, bot: "ops" });
      assert.deepEqual(await ops.status(), {
        bot: "ops",
        transport: "webhook",
        webhook: { host: null, pendingUpdateCount: 0 },
        lastUpdateAt: null,
        lastDeliveryAt: null,
      });

      telegram.setWebhookInfo({
        url: "https://user:password@hub.example.com:8443/telegram/ops/webhook?key=secret-in-query",
        has_custom_certificate: false,
        pending_update_count: 3,
        last_error_date: 1_800_000_000,
        last_error_message: "Wrong response from the webhook: 502 Bad Gateway",
        max_connections: 40,
      });
      const startedAt = Date.now();
      assert.equal((await hub.webhook(messageUpdate("hello"))).status, 200);
      await hub.drain();
      const status = await ops.status();
      assert.deepEqual(status.webhook, {
        host: "hub.example.com:8443",
        pendingUpdateCount: 3,
        lastErrorDate: new Date(1_800_000_000_000).toISOString(),
        lastErrorMessage: "Wrong response from the webhook: 502 Bad Gateway",
      });
      assert.ok(Date.parse(status.lastUpdateAt!) >= startedAt);
      assert.ok(Date.parse(status.lastDeliveryAt!) >= Date.parse(status.lastUpdateAt!));
      const otherStatus = await other.status();
      assert.equal(otherStatus.lastUpdateAt, status.lastUpdateAt, "the last update is the bot's");
      assert.equal(otherStatus.lastDeliveryAt, null, "the message was delivered to ops only");

      const raw = await hub.api("GET", "/v1/bots/ops/status");
      const text = JSON.stringify(raw.body);
      for (const secret of [BOT_TOKEN, hub.hub.ctx.config.bots.get("ops")!.webhookSecret, "password", "secret-in-query", "/telegram/ops/webhook"]) {
        assert.ok(!text.includes(secret), `the status does not contain ${secret}`);
      }
    } finally {
      await hub.close();
      await app.close();
      await telegram.close();
    }
  });

  it("does not call getWebhookInfo in polling mode, and answers only for a bot the app may use", async () => {
    const telegram = await startFakeTelegram();
    const config = baseConfig("http://127.0.0.1:9");
    delete (config as { publicUrl?: string }).publicUrl;
    (config.bots as Record<string, unknown>).spare = { tokenEnv: "SPARE_BOT_TOKEN" };
    config.apps.other.bots = ["ops", "spare"];
    const hub = await startHub(telegram, config, { ...ENV, SPARE_BOT_TOKEN: "654321:TEST-placeholder-token-not-real-111111" });
    try {
      const status = await hub.api("GET", "/v1/bots/ops/status");
      assert.equal(status.status, 200);
      assert.deepEqual(status.body.result, { bot: "ops", transport: "polling", lastUpdateAt: null, lastDeliveryAt: null });
      assert.equal(telegram.callsTo("getWebhookInfo").length, 0);
      assert.equal((await hub.api("GET", "/v1/bots/spare/status")).status, 403);
      assert.equal((await hub.api("GET", "/v1/bots/spare/status", undefined, OTHER_APP_KEY)).status, 200);
      assert.equal((await hub.api("GET", "/v1/bots/nope/status")).status, 404);
      assert.equal((await hub.api("GET", "/v1/bots/ops/status", undefined, "thk_wrong")).status, 401);
    } finally {
      await hub.close();
      await telegram.close();
    }
  });
});

describe("app alerts", () => {
  const SPARE_BOT_TOKEN = "654321:TEST-placeholder-token-not-real-111111";

  it("posts '[<app>] <text>' with the hub's alert bot, which no app may use, and collapses the same app and key for 10 minutes", async () => {
    const telegram = await startFakeTelegram();
    const config = baseConfig("http://127.0.0.1:9", { alerts: { bot: "spare", chatId: OWNER, threadId: 7 } });
    (config.bots as Record<string, unknown>).spare = { tokenEnv: "SPARE_BOT_TOKEN" };
    let clock = Date.now();
    const hub = await startHub(telegram, config, { ...ENV, SPARE_BOT_TOKEN }, () => clock);
    const ops = createTelegramHub({ url: hub.url, appKey: APP_KEY });
    const other = createTelegramHub({ url: hub.url, appKey: OTHER_APP_KEY });
    try {
      assert.deepEqual(await ops.alert({ text: "  Disk almost full on db-1\n", key: "disk:db-1" }), { sent: true });
      await hub.drain();
      const first = telegram.callsTo("sendMessage")[0]!;
      assert.equal(first.token, SPARE_BOT_TOKEN);
      assert.deepEqual(first.params, { chat_id: OWNER, message_thread_id: 7, text: "[ops] Disk almost full on db-1" });

      assert.deepEqual(await ops.alert({ text: "Disk still full on db-1", key: "disk:db-1" }), { sent: false });
      assert.deepEqual(await other.alert({ text: "Disk almost full on db-1", key: "disk:db-1" }), { sent: true }, "the key of another app does not collapse it");
      assert.deepEqual(await ops.alert({ text: "Backup failed" }), { sent: true });
      assert.deepEqual(await ops.alert({ text: " Backup failed " }), { sent: false }, "without a key, the same text is collapsed");
      assert.deepEqual(await ops.alert({ text: "Backup failed twice" }), { sent: true });
      clock += 10 * 60_000;
      assert.deepEqual(await ops.alert({ text: "Disk still full on db-1", key: "disk:db-1" }), { sent: true });
      await hub.drain();
      assert.deepEqual(
        telegram.callsTo("sendMessage").map((call) => call.params.text),
        ["[ops] Disk almost full on db-1", "[other] Disk almost full on db-1", "[ops] Backup failed", "[ops] Backup failed twice", "[ops] Disk still full on db-1"],
      );
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("keeps the hub's own alerts apart from the keys apps choose", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } }));
    const ops = createTelegramHub({ url: hub.url, appKey: APP_KEY, bot: "ops" });
    try {
      assert.deepEqual(await ops.alert({ text: "Looks like a hub alert", key: "failed:send:ops" }), { sent: true });
      await hub.drain();
      telegram.failNext("sendMessage", { error_code: 400, description: "Bad Request: chat not found" });
      await ops.broadcast({ chatIds: [MEMBER], params: { text: "Maintenance at 23:00" } });
      await hub.drain();
      const texts = telegram.callsTo("sendMessage").map((call) => String(call.params.text));
      assert.equal(texts.length, 3, "the app's alert, the refused broadcast, then the hub's alert about it");
      assert.equal(texts[0], "[ops] Looks like a hub alert");
      assert.match(texts[2]!, /^\[telegram-hub\] send job \d+ for app "ops" failed: Bad Request: chat not found$/);
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("sends an alert with an image URL or an uploaded image as a photo, the text as its caption", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER, threadId: 7 } }));
    const ops = createTelegramHub({ url: hub.url, appKey: APP_KEY });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    try {
      assert.deepEqual(await ops.alert({ text: "Draft ready: set this cover", image: "https://example.com/cover.jpg" }), { sent: true });
      assert.deepEqual(await ops.alert({ text: "Draft ready: set this cover", image: { data: png, filename: "cover.png" }, key: "draft:42" }), { sent: true });
      assert.deepEqual(await ops.alert({ text: "Draft ready: set this cover" }), { sent: true }, "the same text without an image is another alert");
      assert.deepEqual(await ops.alert({ text: "Draft ready: set this cover", image: "https://example.com/cover.jpg" }), { sent: false }, "the same text and image are collapsed");
      await hub.drain();
      const photos = telegram.callsTo("sendPhoto");
      assert.equal(photos.length, 2);
      assert.deepEqual(photos[0]!.params, { chat_id: OWNER, message_thread_id: 7, caption: "[ops] Draft ready: set this cover", photo: "https://example.com/cover.jpg" });
      assert.deepEqual(photos[1]!.params, { chat_id: String(OWNER), message_thread_id: "7", caption: "[ops] Draft ready: set this cover" });
      assert.equal(photos[1]!.files?.photo?.name, "cover.png");
      assert.deepEqual(new Uint8Array(photos[1]!.files!.photo!.bytes), png);
      assert.deepEqual(telegram.callsTo("sendMessage").map((call) => call.params.text), ["[ops] Draft ready: set this cover"]);

      const listed = await hub.api("GET", "/admin/jobs?status=done&app=_hub&payload=true", undefined, ADMIN_KEY);
      const upload = listed.body.result.jobs.map((job: { payload: { upload?: unknown } }) => job.payload.upload).find(Boolean);
      assert.deepEqual(upload, { field: "photo", filename: "cover.png", type: "application/octet-stream", bytes: png.length }, "the listing shows the file's size, not its content");
      const stored = hub.hub.ctx.store.listJobs({ status: "done", app: "_hub", limit: 10 }).map((job) => JSON.parse(job.payload) as { upload?: { data: string } });
      assert.deepEqual(stored.filter((payload) => payload.upload).map((payload) => payload.upload!.data), [""], "a sent file is dropped from its job");
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("sends the text alone when Telegram refuses the image", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } }));
    const ops = createTelegramHub({ url: hub.url, appKey: APP_KEY });
    try {
      telegram.failNext("sendPhoto", { error_code: 400, description: "Bad Request: wrong file identifier/HTTP URL specified" });
      assert.deepEqual(await ops.alert({ text: "Draft ready", image: "https://example.com/missing.jpg" }), { sent: true });
      await hub.drain();
      assert.deepEqual(telegram.callsTo("sendMessage").map((call) => call.params), [
        { chat_id: OWNER, text: "[ops] Draft ready\n(sendPhoto refused by Telegram: Bad Request: wrong file identifier/HTTP URL specified)" },
      ]);
      assert.equal((await fetch(`${hub.url}/healthz`)).status, 200, "the alert reached the chat");
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("refuses an invalid image, and a text too long for a caption, with a 400", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } }));
    try {
      const invalid: unknown[] = [
        { text: "ok", image: "" },
        { text: "ok", image: "not a url" },
        { text: "ok", image: "ftp://example.com/a.jpg" },
        { text: "ok", image: `https://example.com/${"a".repeat(2048)}` },
        { text: "ok", image: 7 },
        { text: "x".repeat(1019), image: "https://example.com/a.jpg" },
      ];
      for (const body of invalid) assert.equal((await hub.api("POST", "/v1/alerts", body)).status, 400, JSON.stringify(body).slice(0, 80));
      const longest = await hub.api("POST", "/v1/alerts", { text: "x".repeat(1018), image: "https://example.com/a.jpg" });
      assert.equal(longest.status, 200, "1024 characters with the '[ops] ' prefix");
      await assert.rejects(createTelegramHub({ url: hub.url, appKey: APP_KEY }).alert({ text: "ok", image: { data: new Uint8Array(), filename: "empty.png" } }), (error: HubApiError) => error.status === 400);
      const tooLarge = new Uint8Array(10 * 1024 * 1024 + 1);
      await assert.rejects(createTelegramHub({ url: hub.url, appKey: APP_KEY }).alert({ text: "ok", image: { data: tooLarge, filename: "big.png" } }), (error: HubApiError) => error.status === 413);
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("answers 503 when the hub has no alert chat", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9"));
    try {
      const response = await hub.api("POST", "/v1/alerts", { text: "Disk almost full" });
      assert.equal(response.status, 503);
      assert.equal(response.body.ok, false);
      assert.equal(response.body.error_code, 503);
      assert.match(response.body.description, /`alerts` is not set/);
      await assert.rejects(createTelegramHub({ url: hub.url, appKey: APP_KEY }).alert({ text: "Disk almost full" }), (error: HubApiError) => error.status === 503);
      assert.equal(telegram.calls.length, 0);
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("refuses an invalid text or key with a 400, and a missing or wrong app key with a 401", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } }));
    try {
      const invalid: unknown[] = [
        {},
        { text: "" },
        { text: " \n\t " },
        { text: 42 },
        { text: "x".repeat(3501) },
        { text: "ok", key: "" },
        { text: "ok", key: "two words" },
        { text: "ok", key: "k".repeat(65) },
        { text: "ok", key: "clé" },
        { text: "ok", key: 7 },
        { text: "ok", key: null },
        ["ok"],
      ];
      for (const body of invalid) {
        const response = await hub.api("POST", "/v1/alerts", body);
        assert.equal(response.status, 400, JSON.stringify(body));
        assert.equal(response.body.error_code, 400);
      }
      const longest = await hub.api("POST", "/v1/alerts", { text: ` ${"x".repeat(3500)} `, key: "a:B.9_-" });
      assert.deepEqual(longest, { status: 200, body: { ok: true, result: { sent: true } } }, "3500 characters once trimmed, and every kind of key character");

      assert.equal((await hub.api("POST", "/v1/alerts", { text: "ok" }, "thk_wrong")).status, 401);
      const anonymous = await fetch(`${hub.url}/v1/alerts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "ok" }) });
      assert.equal(anonymous.status, 401);
      await hub.drain();
      assert.deepEqual(telegram.callsTo("sendMessage").map((call) => call.params.text), [`[ops] ${"x".repeat(3500)}`]);
    } finally {
      await hub.close();
      await telegram.close();
    }
  });
});

describe("health", () => {
  const TEN_MINUTES = 10 * 60_000;
  const BAD_GATEWAY = { error_code: 502, description: "Bad Gateway" };

  async function health(hub: TestHub) {
    const response = await fetch(`${hub.url}/healthz`);
    return { status: response.status, text: await response.text() };
  }

  it("answers 503 once a webhook bot's Bot API checks have failed for ten minutes, without details", async () => {
    const telegram = await startFakeTelegram();
    let clock = Date.now();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9"), ENV, () => clock);
    try {
      telegram.failNext("getWebhookInfo", BAD_GATEWAY, BAD_GATEWAY, BAD_GATEWAY);
      await hub.hub.checkWebhooks();
      clock += TEN_MINUTES / 2;
      await hub.hub.checkWebhooks();
      assert.equal((await health(hub)).status, 200, "two failed checks five minutes apart are not enough");
      clock += TEN_MINUTES / 2;
      await hub.hub.checkWebhooks();
      const failing = await health(hub);
      assert.equal(failing.status, 503);
      assert.deepEqual(JSON.parse(failing.text), { ok: false, description: "Bot API calls have failed for 10 minutes or more for 1 bot(s)" });
      assert.ok(!failing.text.includes(BOT_TOKEN) && !failing.text.includes("ops"));
      await hub.hub.checkWebhooks();
      assert.deepEqual(await health(hub), { status: 200, text: '{"ok":true}' });
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("counts a polling bot's failed getUpdates calls until one succeeds", async () => {
    const telegram = await startFakeTelegram();
    const config = baseConfig("http://127.0.0.1:9");
    delete (config as { publicUrl?: string }).publicUrl;
    let clock = Date.now();
    const hub = await startHub(telegram, config, ENV, () => clock);
    const getUpdatesCalls = async (count: number) => {
      for (let i = 0; i < 400 && telegram.callsTo("getUpdates").length < count; i++) await sleep(10);
      assert.ok(telegram.callsTo("getUpdates").length >= count, `${count} getUpdates calls`);
    };
    try {
      telegram.failNext("getUpdates", BAD_GATEWAY, BAD_GATEWAY);
      await hub.hub.start();
      // The second call starts after the first failure was recorded.
      await getUpdatesCalls(2);
      clock += TEN_MINUTES;
      assert.equal((await health(hub)).status, 503);
      // The fourth call starts after the third one succeeded.
      await getUpdatesCalls(4);
      assert.equal((await health(hub)).status, 200);
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("answers 503 while a message to the alert chat failed or was dead-lettered in the last 24 hours", async () => {
    const telegram = await startFakeTelegram();
    let offset = 0;
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: GROUP, threadId: 6 } }), ENV, () => Date.now() + offset);
    const expected503 = { ok: false, description: "1 message(s) to the alert chat failed or were dead-lettered in the last 24 hours, and none was delivered after them" };
    try {
      telegram.failNext("sendMessage", BAD_GATEWAY, BAD_GATEWAY, BAD_GATEWAY);
      assert.deepEqual(await hub.api("POST", "/v1/alerts", { text: "Disk almost full", key: "disk" }), { status: 200, body: { ok: true, result: { sent: true } } });
      await hub.drain();
      const dead = await health(hub);
      assert.equal(dead.status, 503, "dead-lettered after maxDeliveryAttempts");
      assert.deepEqual(JSON.parse(dead.text), expected503);
      assert.ok(!dead.text.includes("Disk") && !dead.text.includes(String(GROUP)));
      assert.equal((await hub.api("POST", "/admin/jobs/replay", { app: "_hub" }, ADMIN_KEY)).body.result.replayed, 1);
      await hub.drain();
      assert.deepEqual(await health(hub), { status: 200, text: '{"ok":true}' }, "the replayed alert was sent");

      telegram.failNext("sendMessage", { error_code: 400, description: "Bad Request: message thread not found" });
      assert.deepEqual(await hub.api("POST", "/v1/alerts", { text: "Nightly backup failed", key: "backup" }), { status: 200, body: { ok: true, result: { sent: true } } });
      await hub.drain();
      const refused = await health(hub);
      assert.equal(refused.status, 503, "refused by the alert chat");
      assert.deepEqual(JSON.parse(refused.text), expected503);
      offset += 24 * 3600_000 - 1000;
      assert.equal((await health(hub)).status, 503, "still within 24 hours");
      offset += 1000;
      assert.deepEqual(await health(hub), { status: 200, text: '{"ok":true}' });
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("answers 200 again as soon as a later message reaches the alert chat", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: GROUP, threadId: 6 } }));
    const THREAD_NOT_FOUND = { error_code: 400, description: "Bad Request: message thread not found" };
    try {
      telegram.failNext("sendMessage", THREAD_NOT_FOUND, THREAD_NOT_FOUND);
      await hub.api("POST", "/v1/alerts", { text: "Nightly backup failed", key: "backup" });
      await hub.drain();
      assert.equal((await health(hub)).status, 503, "refused by the alert chat");
      await hub.api("POST", "/v1/alerts", { text: "Disk almost full", key: "disk" });
      await hub.drain();
      const stillFailing = await health(hub);
      assert.equal(stillFailing.status, 503, "an alert chat that keeps refusing stays at 503");
      assert.match(JSON.parse(stillFailing.text).description, /^2 message\(s\) to the alert chat failed/);

      await hub.api("POST", "/v1/alerts", { text: "Certificate expires in 7 days", key: "cert" });
      await hub.drain();
      assert.equal(telegram.callsTo("sendMessage").length, 3);
      assert.deepEqual(await health(hub), { status: 200, text: '{"ok":true}' }, "the third alert was delivered");
    } finally {
      await hub.close();
      await telegram.close();
    }
  });
});

describe("webhook check", () => {
  const HUB_WEBHOOK_URL = "https://hub.example.com/telegram/ops/webhook";

  it("sets the webhook again and raises one alert when Telegram has no webhook or another URL for the bot", async () => {
    const telegram = await startFakeTelegram();
    let clock = Date.now();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } }), ENV, () => clock);
    const alerts = () => telegram.callsTo("sendMessage").map((call) => String(call.params.text));
    try {
      telegram.setWebhookInfo({ url: HUB_WEBHOOK_URL, pending_update_count: 0 });
      await hub.hub.checkWebhooks();
      assert.equal(telegram.callsTo("setWebhook").length, 0, "the hub's own URL is left alone");

      telegram.setWebhookInfo({ url: "", pending_update_count: 42 });
      await hub.hub.checkWebhooks();
      await hub.hub.checkWebhooks();
      await hub.drain();
      const sets = telegram.callsTo("setWebhook");
      assert.equal(sets.length, 2, "each check sets the webhook again");
      assert.deepEqual(sets[0]!.params, {
        url: HUB_WEBHOOK_URL,
        secret_token: hub.hub.ctx.config.bots.get("ops")!.webhookSecret,
        allowed_updates: ["message", "edited_message", "callback_query", "my_chat_member"],
      });
      assert.deepEqual(alerts(), ["[telegram-hub] bot ops: Telegram has no webhook for this bot (pending updates: 42); the hub set it again"], "one alert for both checks");

      clock += 10 * 60_000;
      telegram.setWebhookInfo({ url: "https://dev.example.net/telegram/ops/webhook?key=secret-in-query", pending_update_count: 3 });
      telegram.failNext("setWebhook", { error_code: 400, description: "Bad Request: bad webhook: Failed to resolve host" });
      await hub.hub.checkWebhooks();
      await hub.drain();
      assert.equal(
        alerts().at(-1),
        "[telegram-hub] bot ops: the webhook points to another URL (host dev.example.net) than the hub's (pending updates: 3); setting it again failed: setWebhook failed (400): Bad Request: bad webhook: Failed to resolve host",
      );
      assert.ok(!alerts().join("\n").includes("secret-in-query"), "the alert gives the host only");
    } finally {
      await hub.close();
      await telegram.close();
    }
  });

  it("raises an alert when the bot cannot be set up at startup", async () => {
    const telegram = await startFakeTelegram();
    const hub = await startHub(telegram, baseConfig("http://127.0.0.1:9", { alerts: { bot: "ops", chatId: OWNER } }));
    try {
      telegram.failNext("setWebhook", { error_code: 400, description: "Bad Request: bad webhook: Failed to resolve host" });
      await hub.hub.start();
      await hub.drain();
      assert.deepEqual(
        telegram.callsTo("sendMessage").map((call) => call.params.text),
        ["[telegram-hub] bot ops: setup failed at startup: setWebhook failed (400): Bad Request: bad webhook: Failed to resolve host"],
      );
    } finally {
      await hub.close();
      await telegram.close();
    }
  });
});

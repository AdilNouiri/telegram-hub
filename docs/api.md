# SDK and HTTP API

The SDK (`@telegram-hub/sdk`) is a thin layer on top of the HTTP API; an app written in
another language can call the API directly (last part of this document).

## The client

```ts
import { createTelegramHub } from "@telegram-hub/sdk";

const hub = createTelegramHub({
  url: "https://hub.example.com",          // address of the hub
  appKey: process.env.HUB_APP_KEY!,        // the app's key (the hub only knows its hash)
  signingSecret: process.env.HUB_SIGNING_SECRET, // only needed to receive events
  bot: "ops",                              // default bot; each call can pass `bot`
});
```

| method | purpose |
|---|---|
| `send({ chatId, text, parseMode?, threadId?, replyToMessageId?, silent?, buttons?, replyMarkup?, extra? })` | `sendMessage`; plain text longer than 4096 characters is split by the hub (the last part is returned) |
| `edit({ chatId, messageId, text, … })` | `editMessageText` |
| `answer({ callbackQueryId, text?, showAlert? })` | `answerCallbackQuery` for the app's own buttons |
| `sendPhoto` / `sendVideo` / `sendDocument({ chatId, file, caption?, … })` | by HTTPS URL, by `file_id`, or a local file `{ data, filename }` (`data`: a `Blob`, `Buffer` or `Uint8Array`) uploaded as `multipart/form-data`, 50 MB max ([Uploading files](#uploading-files)) |
| `deleteMessage({ chatId, messageId })` | `deleteMessage` |
| `call(method, params, bot?)` | any allowed method, with raw Bot API parameters (`sendMediaGroup`, `sendChatAction`, `pinChatMessage`…) |
| `prompt({ chatId, text, options \| input, mode?, ttlSeconds?, role?, metadata?, … })` | generic action message (see below) |
| `ask({ chatId, text, options })` | question with buttons, single answer |
| `askText({ chatId, text, placeholder? })` | question with a free-text answer (ForceReply) |
| `updatePrompt(id, { text?, options? })` / `closePrompt(id, { text? })` / `getPrompt(id)` | change or close a prompt |
| `broadcast({ chatIds, params, method? })` / `getBroadcast(id)` | send to several chats through the queue, with a result per chat |
| `downloadFile(fileId)` | downloads a received file (the token stays in the hub) |
| `status(bot?)` | the bot's transport, its webhook state as Telegram reports it, its last update and the last delivery to this app ([Bot status](#bot-status)) |
| `verifyAndParse(headers, rawBody)` | verifies and decodes an event |

Every method that takes `chatId` takes `group` instead, the key of a
[named group](configuration.md#named-groups): `hub.send({ group: "client", text: "Deployed" })`
(see [Sending to a named group](#sending-to-a-named-group)).

`buttons` is a shortcut for an inline keyboard: `[[{ text: "Approve", data: "rv:ok:42" }, { text: "Docs", url: "https://…" }]]`.
`replyMarkup` accepts an inline keyboard, a reply keyboard (`keyboard`), `remove_keyboard` or `force_reply` as is.

Errors are `HubApiError` (`status`, `description`, and `retryAfter` in seconds for a 429).

`parseMode` is `"HTML"`, `"MarkdownV2"` or `"Markdown"`, Telegram's legacy mode kept for
backward compatibility; the hub passes it to Telegram unchanged.
Escaping for `parse_mode`: `escapeHtml`, `escapeMarkdownV2`, `escapeMarkdownV2Code`,
`escapeMarkdownV2Url` (rules from https://core.telegram.org/bots/api#formatting-options); there is
no helper for the legacy `Markdown` mode.

## Receiving events

The hub sends a JSON `POST` to `deliveryUrl` with:

| header | contents |
|---|---|
| `x-hub-timestamp` | Unix seconds at which the event was sent |
| `x-hub-signature` | `v1=` + hexadecimal HMAC-SHA256 of `"<timestamp>.<raw body>"` with the app's secret |
| `x-hub-event-id` | stable identifier of the event |
| `x-hub-event-type` | `message`, `command`, `callback`, `answer` or `member` |

Any 2xx response counts as an acknowledgement; otherwise the hub retries (exponential backoff), then
moves the event to the dead letters. The SDK verifies the signature **on the raw body** and rejects a
timestamp more than 5 minutes away (`toleranceSeconds`).

```ts
import { nodeHandler, expressHandler, fetchHandler } from "@telegram-hub/sdk";

// node:http
http.createServer(nodeHandler({ signingSecret }, onEvent));

// Express: the body must stay raw on this route
app.post("/telegram/events", express.raw({ type: "application/json" }), expressHandler({ signingSecret }, onEvent));

// fetch (Hono, Bun, Deno, Next.js routes…): (Request) => Promise<Response>
export const POST = fetchHandler({ signingSecret }, onEvent);
```

The handler answers 200 when `onEvent` finishes, 401 if the signature is wrong, and 500 if
`onEvent` throws an error (the hub will retry). `express.raw`: https://expressjs.com/en/api/express/

### Event types

Common fields: `id`, `type`, `bot`, `updateId`, `receivedAt`, `chat`, `from`, `threadId`
(forum topic), `update` (the raw Telegram update).

| `type` | fields | origin |
|---|---|---|
| `message` | `message`, `text` (text or caption), `files`, `edited`, `replyToMessageId` | message or edited message |
| `command` | `command` (lowercase, without `/` or `@bot`), `args` (payload for `/start`), `message`, `files`, `edited`, `replyToMessageId` | `/command` |
| `callback` | `callbackQueryId`, `data`, `messageId`, `callbackQuery` | app button (routed prefix); the app must call `answer` |
| `answer` | `promptId`, `kind` (`button`/`text`), `option`, `text`, `message`, `files`, `promptMessageId`, `closed`, `metadata` | answer to a prompt; the hub has already answered the click |
| `member` | `scope` (`bot` = the bot itself added/removed/blocked, `user`), `member`, `oldStatus`, `newStatus`, `change` | `my_chat_member` / `chat_member` |

`files` describes the attachments (`kind`, `fileId`, `fileUniqueId`, `fileSize`, `fileName`,
`mimeType`); the content is fetched with `hub.downloadFile(fileId)`.

`replyToMessageId` is set on a `message` or `command` event when the message replies to a
message that the receiving app sent through the hub. A reply that is not a command goes to that
app whatever the routes say; a command reply goes where the routes send it, and only the app that
sent the replied-to message gets `replyToMessageId` (see
[the order of precedence](configuration.md#order-of-precedence)).

### At-least-once delivery: idempotency

The same event can arrive twice (a response lost between the app and the hub is enough).
`event.id` is **stable**: it is `<bot>:<update_id>` and does not change from one delivery to
the next. For an action that must happen only once (billing, publishing):

- **recommended**: write `event.id` to a table with a unique key **in the same transaction**
  as the effect; a duplicate fails on the constraint and does nothing;
- **simple** (a single process): `runOnce(memoryIdempotencyStore(), event.id, handler)`; it does not
  protect across restarts or between replicas;
- on the hub side, a terminal click closes the prompt atomically: a double click produces
  only one `answer` event (duplicate updates and duplicate `callback_query.id` are also
  dropped).

## Prompts: action messages

A prompt is a message whose buttons are managed by the hub. Each click goes back to the app that created
the prompt as an `answer` event, and the hub itself answers the click (`answerCallbackQuery`).

```ts
const { promptId } = await hub.prompt({
  chatId,
  text: "Batch 42: 120 items, 3% unavailable",
  mode: "persistent",                     // stays open until a terminal action, closePrompt or the TTL
  options: [
    [{ label: "Pick a contact", value: "pick" }, { label: "Remove CC", value: "reset" }],
    [{ label: "Publish", value: "post", terminal: true, role: "admin" }, { label: "Reject", value: "reject", terminal: true }],
    [{ label: "Download", url: "https://example.com/export.csv" }],
  ],
  metadata: { job: 42 },                  // returned in every answer event
  ttlSeconds: 86400,
});

// in reaction to a click: change the text and/or the buttons
await hub.updatePrompt(promptId, { text: "Batch 42…\nCC: @contact", options: [...] });
await hub.closePrompt(promptId, { text: "Published" });
```

- `mode: "once"` (the default, and what `ask` does): the first click closes the prompt;
  `"persistent"`: every click is delivered, and only the `terminal: true` options close it.
- A terminal action closes the prompt **before** delivering the event (conditional
  update in the database): two simultaneous clicks produce only one event. The hub appends
  "→ choice (first name)" to the message and removes the buttons.
- Replacing the buttons increments a version encoded in `callback_data`: a click on an
  old keyboard is refused ("This message has changed, please try again.").
- `role` (on an option or on the whole prompt) reserves the click for members of a role of the bot.
- `askText` / `input: { placeholder }` sends a ForceReply; the user's reply to
  that message arrives as an `answer` of `kind: "text"`.
- Expired prompt: the click receives "This question has expired."; the hub removes the buttons.

## Broadcast

```ts
const { broadcastId } = await hub.broadcast({ chatIds: [111, 222, -100333], params: { text: "Maintenance at 22:00" } });
const status = await hub.getBroadcast(broadcastId); // { total, pending, sent, failed, results: [{ chatId, status, messageId?, error? }] }
```

Each send goes through the persistent queue: rate limits are respected, order is kept per
chat, `429` responses are retried after `retry_after`, and permanent refusals (bot blocked, chat not found)
are reported as `failed` without a retry.

## NestJS (no Nest dependency in the SDK)

```ts
// main.ts: keep the raw body (https://docs.nestjs.com/faq/raw-body)
const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });

// telegram-hub.provider.ts
import { createTelegramHub, type TelegramHub } from "@telegram-hub/sdk";
export const TELEGRAM_HUB = Symbol("TELEGRAM_HUB");
export const telegramHubProvider = {
  provide: TELEGRAM_HUB,
  useFactory: (): TelegramHub =>
    createTelegramHub({ url: process.env.HUB_URL!, appKey: process.env.HUB_APP_KEY!, signingSecret: process.env.HUB_SIGNING_SECRET!, bot: "ops" }),
};

// telegram-events.controller.ts
import { Controller, HttpCode, Inject, Post, Req, UnauthorizedException, type RawBodyRequest } from "@nestjs/common";
import type { Request } from "express";
import { HubSignatureError, type HubEvent, type TelegramHub } from "@telegram-hub/sdk";

@Controller("telegram")
export class TelegramEventsController {
  constructor(@Inject(TELEGRAM_HUB) private readonly hub: TelegramHub, private readonly approvals: ApprovalsService) {}

  @Post("events")
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>) {
    let event: HubEvent;
    try {
      event = this.hub.verifyAndParse(req.headers, req.rawBody ?? Buffer.alloc(0));
    } catch (error) {
      if (error instanceof HubSignatureError) throw new UnauthorizedException();
      throw error;
    }
    if (event.type === "answer") await this.approvals.resolve(event.id, event.metadata, event.option?.value);
    return { ok: true };
  }
}
```

The SDK is an ESM module without top-level `await`: a Nest project compiled to CommonJS
loads it with `require()` on Node 24 (the repository's `packaging` test checks this). On the TypeScript side,
use `"module": "nodenext"` so that importing an ESM package from CommonJS is accepted.

## HTTP API

Authentication: `Authorization: Bearer <app key>`. Responses use the Bot API format:
`{ "ok": true, "result": … }` or `{ "ok": false, "error_code": 400, "description": "…", "parameters": { "retry_after": 3 } }`.

| method and path | purpose |
|---|---|
| `POST /v1/bots/<bot>/<method>` | Bot API call (JSON, or `multipart/form-data` to upload a file: see [Uploading files](#uploading-files)); allowed methods: `sendMessage`, `editMessageText`, `editMessageCaption`, `editMessageReplyMarkup`, `editMessageMedia`, `answerCallbackQuery`, `sendPhoto`, `sendDocument`, `sendVideo`, `sendAudio`, `sendVoice`, `sendAnimation`, `sendMediaGroup`, `sendLocation`, `sendChatAction`, `copyMessage`, `forwardMessage`, `deleteMessage`, `pinChatMessage`, `unpinChatMessage`, `getChat`, plus `options.extraMethods` |
| `POST /v1/bots/<bot>/prompts` | create a prompt (body: see `prompt()`) |
| `GET /v1/prompts/<id>` | state of one of the app's prompts |
| `PATCH /v1/prompts/<id>` | `{ text?, parseMode?, options? }` |
| `POST /v1/prompts/<id>/close` | `{ text?, parseMode? }` |
| `POST /v1/bots/<bot>/broadcasts` | `{ chatIds, params, method? }` |
| `GET /v1/broadcasts/<id>` | result per chat |
| `GET /v1/bots/<bot>/files/<file_id>` | file content (`application/octet-stream`), 20 MB max |
| `GET /v1/bots/<bot>/status` | the bot's state, for a diagnostics page ([Bot status](#bot-status)) |

Codes: 400 invalid request (empty text, `callback_data` outside the prefix or longer than 64 bytes…),
401 missing or wrong key, 403 bot, method or chat not allowed, 404 unknown, 409 prompt already
closed, 429 rate limit (with `retry_after`), 502 Telegram unreachable. Errors from
Telegram are returned with their code and description.

### Sending to a named group

A Bot API call (`POST /v1/bots/<bot>/<method>`) or a prompt (`POST /v1/bots/<bot>/prompts`) can
name a group declared in the configuration instead of a chat: `"group": "client"` in place of
`"chat_id"` (or of `"chatId"` for a prompt).

```bash
curl -X POST https://hub.example.com/v1/bots/ops/sendMessage \
  -H "authorization: Bearer $HUB_APP_KEY" -H "content-type: application/json" \
  -d '{ "group": "client", "text": "Deployed" }'
```

The hub replaces the key by the group's chat id (the configured `chatId`, otherwise the chat
linked with `tg-hub groups add-link`), then applies the same checks as for a `chat_id`: the app
must be allowed to use the bot, and the chat must be in the bot's `access.chats` when it has one.
Errors: 400 when both `chat_id` and `group` are given, 404 for an undeclared group, 409 while the
group's chat is not known. `broadcast` takes chat ids only.

### Uploading files

`sendPhoto`, `sendVideo`, `sendDocument`, `sendAudio`, `sendVoice` and `sendAnimation` also accept
a `multipart/form-data` body, to upload a local file instead of giving a URL or a `file_id`. The
fields are the method's Bot API parameters, as Telegram takes them in a form
(https://core.telegram.org/bots/api#sending-files): the file in its own field (`photo`, `video`…),
the other parameters as text, and objects such as `reply_markup` as JSON strings.

```bash
curl -X POST https://hub.example.com/v1/bots/ops/sendVideo \
  -H "authorization: Bearer $HUB_APP_KEY" \
  -F chat_id=-1001234567890 -F caption="Clip of the day" \
  -F 'reply_markup={"inline_keyboard":[[{"text":"Approve","callback_data":"rv:ok:42"}]]}' \
  -F video=@clip.mp4
```

```ts
import { readFile } from "node:fs/promises";

await hub.sendVideo({
  chatId,
  file: { data: await readFile("clip.mp4"), filename: "clip.mp4" },
  caption: "Clip of the day",
  buttons: [[{ text: "Approve", data: "rv:ok:42" }]],
});
```

- The whole body may be up to 50 MB, Telegram's upload limit for files other than photos;
  Telegram itself refuses a photo above 10 MB. Every other request keeps the 1 MB JSON limit, and
  a `multipart/form-data` body sent to another method is refused (400).
- The hub applies the checks of the JSON path: the app may use the bot, the chat is in the
  bot's access lists (`chat_id` arrives as text, and a decimal string counts as the number), the
  caption is not empty, `callback_data` starts with a prefix routed to the app, the send takes a
  rate-limit slot, and a reply to the sent message comes back to the app.
- The hub reads the whole body into memory before it checks the fields, then sends Telegram a new
  form built from the checked fields: an upload occupies several times its size in memory while
  it is handled ([measured figures](deployment.md#memory-and-footprint)).

### Bot status

`getWebhookInfo` is reserved to the hub, so an app's diagnostics page reads
`GET /v1/bots/<bot>/status` (`hub.status()`) instead. Any app that may use the bot can call it:

```json
{
  "bot": "ops",
  "transport": "webhook",
  "webhook": {
    "host": "hub.example.com",
    "pendingUpdateCount": 0,
    "lastErrorDate": "2026-10-12T08:00:00.000Z",
    "lastErrorMessage": "Wrong response from the webhook: 502 Bad Gateway"
  },
  "lastUpdateAt": "2026-10-12T09:15:02.120Z",
  "lastDeliveryAt": "2026-10-12T09:15:02.180Z"
}
```

- `transport` is `webhook` or `polling`.
- `webhook` is only present in webhook mode. The hub calls `getWebhookInfo` for each request:
  `host` is the host (and port) of the URL Telegram calls, `null` when no webhook is set, and
  never its path, query or credentials; `pendingUpdateCount` counts the updates waiting for
  delivery; `lastErrorDate` and `lastErrorMessage` are Telegram's most recent error while
  delivering to the webhook, when it reports one.
- `lastUpdateAt` is when the hub received the bot's last new update, and `lastDeliveryAt` when
  the calling app last acknowledged an event of this bot. Both come from the hub's history, kept
  `retentionDays` days, and are `null` when it holds none.

The answer never contains a token or a secret. In webhook mode, when Telegram cannot be reached,
the call fails like a Bot API call (502, or Telegram's own error code).

### Administration

`Authorization: Bearer $HUB_ADMIN_KEY`.

| path | purpose |
|---|---|
| `GET /healthz` | no authentication; also checks the database. `200 {"ok":true}`, or `503 {"ok":false,"description":...}` once a bot's Bot API calls have failed for 10 minutes or more (`getUpdates` in polling, the `getWebhookInfo` check every 5 minutes in webhook mode); `/admin/metrics` shows which bot and its last error |
| `GET /admin/metrics` | counters, queue depth by state, last error and last update per bot, memory |
| `GET /admin/bots` | `getMe` and `getWebhookInfo` of each bot |
| `POST /admin/bots/<bot>/webhook` | (re)register the webhook (`setWebhook`) |
| `DELETE /admin/bots/<bot>/webhook?drop_pending_updates=true` | delete the webhook |
| `POST /admin/bots/<bot>/commands` | publish the described commands (`setMyCommands`) |
| `GET /admin/jobs?status=dead&app=<app>&limit=50&payload=true` | jobs by state (`pending`, `done`, `failed`, `dead`); content only with `payload=true` |
| `POST /admin/jobs/replay` | `{ "id": 12 }`, `{ "app": "ops-api" }` or `{}` (all dead letters) |
| `GET /admin/groups` | the declared groups with the state of their bots, and the groups and channels each bot is in (see below) |
| `POST /admin/bots/<bot>/groups/<group>/link` | `{ "admin": ["delete_messages", "pin_messages"] }` (optional): a single-use `startgroup` link that adds the bot to a group and links it to `<group>`; answers `{ url, expiresAt }` |
| `POST /admin/bots/<bot>/groups/<group>/leave` | the bot leaves the group's chat (`leaveChat`); 409 while the group's chat is not known |

The `tg-hub` CLI wraps these calls (`HUB_URL`, `HUB_ADMIN_KEY`): `tg-hub bots`,
`tg-hub webhook set ops`, `tg-hub queue`, `tg-hub replay --app ops-api`, `tg-hub metrics`,
`tg-hub groups`, `tg-hub groups add-link ops client --admin delete_messages+pin_messages`,
`tg-hub groups leave ops client`. How links work: [configuration.md](configuration.md#adding-a-bot-to-a-group-and-learning-its-chat-id).

`GET /admin/groups` answers:

```json
{
  "groups": [
    {
      "key": "client", "title": "Client", "chatId": -1001234567890, "chatIdSource": "config",
      "bots": [{ "bot": "ops", "expected": true, "status": "administrator", "rights": ["can_delete_messages"], "changedAt": "2026-10-09T08:00:00.000Z" }]
    },
    { "key": "venture", "chatId": null, "chatIdSource": null, "bots": [{ "bot": "ops", "expected": true, "status": "unknown" }] }
  ],
  "chats": {
    "ops": [
      { "chatId": -1001234567890, "title": "Client", "type": "supergroup", "status": "administrator", "rights": ["can_delete_messages"], "changedAt": "2026-10-09T08:00:00.000Z", "group": "client" }
    ]
  }
}
```

`status` is the bot's last [ChatMember](https://core.telegram.org/bots/api#chatmember) status
(`administrator`, `member`, `restricted`, `left`, `kicked`), or `unknown` when the hub has not
seen the bot join that group. `rights` lists the `can_*` fields (and `is_anonymous`) that are
true while the bot is an administrator. `expected` says whether the group's `bots` lists the bot.
`chatIdSource` is `config`, `link` (learnt from an `add-link` link) or `null` while the chat is
not known; `linkedChatId` appears when a link points elsewhere than the configured `chatId`.

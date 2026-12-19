# SDK and HTTP API

The SDK (`@adilnouiri/telegram-hub-sdk`) is a thin layer on top of the HTTP API; an app written in
another language can call the API directly (last part of this document).

## The client

```ts
import { createTelegramHub } from "@adilnouiri/telegram-hub-sdk";

const hub = createTelegramHub({
  url: "https://hub.example.com",          // address of the hub
  appKey: process.env.HUB_APP_KEY!,        // the app's key (the hub only knows its hash)
  signingSecret: process.env.HUB_SIGNING_SECRET, // only needed to receive events
  bot: "ops",                              // default bot; each call can pass `bot`
  timeoutMs: 30_000,                       // the default; a call that sends a file waits at least 90 s
});
```

The hub waits up to `rateLimits.maxWaitMs` (10 s by default) for a free slot, then gives Telegram
30 s per call, or 60 s for a method that sends a file (`sendPhoto`, `sendVideo`, `sendDocument`,
`sendAudio`, `sendVoice`, `sendAnimation`). A client that gives up first does not know whether the
message was sent.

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
| `alert({ text, key?, image? })` | posts `[<app>] <text>` to the hub's alert chat, as the caption of a photo when `image` (an http(s) URL or a local file `{ data, filename }`) is given, and returns `{ sent }`, which is `false` when the same `key` was posted less than 10 minutes ago ([Alerts](#alerts)) |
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

Any 2xx response within `deliveryTimeoutMs` counts as an acknowledgement; otherwise the hub retries
(exponential backoff, for about 7 h 47 min with the default options), then moves the event to the
dead letters (see [Answer within `deliveryTimeoutMs`](#answer-within-deliverytimeoutms)). An app that
comes back after a long outage receives its waiting events at the next retry, which can be up to
`retryMaxMs` (15 min, +20%) later. Before it acts on a delivery,
a receiver checks the signature **on the raw body** and the timestamp
([Verifying a delivery](#verifying-a-delivery)); the SDK does both.

```ts
import { nodeHandler, expressHandler, fetchHandler } from "@adilnouiri/telegram-hub-sdk";

// node:http
http.createServer(nodeHandler({ signingSecret }, onEvent));

// Express: the body must stay raw on this route
app.post("/telegram/events", express.raw({ type: "application/json" }), expressHandler({ signingSecret }, onEvent));

// fetch (Hono, Bun, Deno, Next.js routes…): (Request) => Promise<Response>
export const POST = fetchHandler({ signingSecret }, onEvent);
```

The handler answers 200 when `onEvent` finishes, 401 if the signature is wrong, and 500 if
`onEvent` throws an error (the hub will retry). `express.raw`: https://expressjs.com/en/api/express/

### Verifying a delivery

Every receiver must check each delivery before it acts on it, and answer 401 when a check fails:

1. **Signature.** Compute the HMAC-SHA256 of `<x-hub-timestamp>.<raw body>` with the app's signing
   secret, and compare its hexadecimal form, in constant time, with the part of `x-hub-signature`
   after `v1=`. Use the body bytes exactly as received: parsing the JSON and serialising it again
   changes the bytes, and the check then fails.
2. **Timestamp, 300 seconds.** Refuse the delivery when `x-hub-timestamp` is more than 300 seconds
   before or after the receiver's own clock. The signature proves that the hub wrote the request,
   but not when: without this check, anyone who captured one delivery could send it again at any
   later time, and it would still verify.

The SDK applies both rules in `verifyAndParse` and in its handlers (`toleranceSeconds`, 300 by
default); a receiver written without the SDK must apply them itself. The hub signs each attempt
at the moment it sends it, so a retry, or a dead letter replayed days later, still carries a
current timestamp. A receiver that refuses fresh deliveries because of the timestamp has a clock
that is off: keep it synchronised (NTP).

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

### Event examples

Complete bodies as the hub delivers them, recorded on 2026-10-12 from the hub running against a
local fake Bot API. The ids, names and file ids are placeholders, and the order of the fields in a
real body can differ.

#### `message`

Alice replies with a photo and a caption to message 100, which the app sent, so the event goes to
that app with `replyToMessageId`. `text` holds the caption, and `files` the largest size of the
photo.

```json
{
  "id": "ops:815000101",
  "type": "message",
  "bot": "ops",
  "updateId": 815000101,
  "receivedAt": "2026-10-12T05:30:03.140Z",
  "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
  "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
  "edited": false,
  "message": {
    "message_id": 102,
    "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
    "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
    "date": 1791783001,
    "reply_to_message": {
      "message_id": 100,
      "from": { "id": 1000000001, "is_bot": true, "first_name": "Ops" },
      "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
      "date": 1791783000,
      "text": "Invoice 42 is ready. Reply with the signed copy."
    },
    "photo": [
      {
        "file_id": "AgACAgIAAxkBAAIB-example-photo-small",
        "file_unique_id": "AQADexample-small",
        "file_size": 1480,
        "width": 90,
        "height": 68
      },
      {
        "file_id": "AgACAgIAAxkBAAIB-example-photo-large",
        "file_unique_id": "AQADexample-large",
        "file_size": 182340,
        "width": 1280,
        "height": 960
      }
    ],
    "caption": "Signed copy"
  },
  "files": [
    {
      "kind": "photo",
      "fileId": "AgACAgIAAxkBAAIB-example-photo-large",
      "fileUniqueId": "AQADexample-large",
      "fileSize": 182340
    }
  ],
  "text": "Signed copy",
  "replyToMessageId": 100,
  "update": {
    "update_id": 815000101,
    "message": {
      "message_id": 102,
      "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
      "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
      "date": 1791783001,
      "reply_to_message": {
        "message_id": 100,
        "from": { "id": 1000000001, "is_bot": true, "first_name": "Ops" },
        "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
        "date": 1791783000,
        "text": "Invoice 42 is ready. Reply with the signed copy."
      },
      "photo": [
        {
          "file_id": "AgACAgIAAxkBAAIB-example-photo-small",
          "file_unique_id": "AQADexample-small",
          "file_size": 1480,
          "width": 90,
          "height": 68
        },
        {
          "file_id": "AgACAgIAAxkBAAIB-example-photo-large",
          "file_unique_id": "AQADexample-large",
          "file_size": 182340,
          "width": 1280,
          "height": 960
        }
      ],
      "caption": "Signed copy"
    }
  }
}
```

#### `command`

`/deploy web` in topic 42 of a forum supergroup, routed by
`{ "command": "deploy", "app": "ops-api" }`.

```json
{
  "id": "ops:815000102",
  "type": "command",
  "bot": "ops",
  "updateId": 815000102,
  "receivedAt": "2026-10-12T05:30:03.141Z",
  "chat": { "id": -1001234567890, "title": "Ops team", "type": "supergroup", "is_forum": true },
  "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
  "threadId": 42,
  "edited": false,
  "message": {
    "message_id": 3071,
    "message_thread_id": 42,
    "is_topic_message": true,
    "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
    "chat": {
      "id": -1001234567890,
      "title": "Ops team",
      "type": "supergroup",
      "is_forum": true
    },
    "date": 1791783002,
    "text": "/deploy web",
    "entities": [{ "type": "bot_command", "offset": 0, "length": 7 }]
  },
  "files": [],
  "command": "deploy",
  "args": "web",
  "update": {
    "update_id": 815000102,
    "message": {
      "message_id": 3071,
      "message_thread_id": 42,
      "is_topic_message": true,
      "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
      "chat": {
        "id": -1001234567890,
        "title": "Ops team",
        "type": "supergroup",
        "is_forum": true
      },
      "date": 1791783002,
      "text": "/deploy web",
      "entities": [{ "type": "bot_command", "offset": 0, "length": 7 }]
    }
  }
}
```

#### `callback`

A press on the app's own button `rv:ok:42`, routed by `{ "callbackPrefix": "rv", "app": "ops-api" }`.
The app answers it with `hub.answer({ callbackQueryId })`.

```json
{
  "id": "ops:815000103",
  "type": "callback",
  "bot": "ops",
  "updateId": 815000103,
  "receivedAt": "2026-10-12T05:30:03.142Z",
  "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
  "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
  "callbackQueryId": "4382109876543210001",
  "data": "rv:ok:42",
  "callbackQuery": {
    "id": "4382109876543210001",
    "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
    "message": {
      "message_id": 100,
      "from": { "id": 1000000001, "is_bot": true, "first_name": "Ops" },
      "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
      "date": 1791783000,
      "text": "Invoice 42 is ready. Reply with the signed copy.",
      "reply_markup": {
        "inline_keyboard": [[{ "text": "Approve", "callback_data": "rv:ok:42" }]]
      }
    },
    "chat_instance": "-5214398765432100001",
    "data": "rv:ok:42"
  },
  "messageId": 100,
  "update": {
    "update_id": 815000103,
    "callback_query": {
      "id": "4382109876543210001",
      "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
      "message": {
        "message_id": 100,
        "from": { "id": 1000000001, "is_bot": true, "first_name": "Ops" },
        "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
        "date": 1791783000,
        "text": "Invoice 42 is ready. Reply with the signed copy.",
        "reply_markup": {
          "inline_keyboard": [[{ "text": "Approve", "callback_data": "rv:ok:42" }]]
        }
      },
      "chat_instance": "-5214398765432100001",
      "data": "rv:ok:42"
    }
  }
}
```

#### `answer`

A press on "Deploy" in a prompt created with
`options: [[{ label: "Deploy", value: "deploy", terminal: true }, { label: "Cancel", value: "cancel", terminal: true }]]`
and `metadata: { service: "web", release: "2026.10.12" }`. The hub has already answered the click
and closed the prompt (`closed: true`). An answer to a text prompt has `kind: "text"` and no
`option`; it carries `text`, `message` (the user's reply) and that message's `files`.

```json
{
  "id": "ops:815000104",
  "type": "answer",
  "bot": "ops",
  "updateId": 815000104,
  "receivedAt": "2026-10-12T05:30:03.143Z",
  "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
  "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
  "promptId": "o77TvIfliXvs",
  "promptMessageId": 101,
  "kind": "button",
  "option": { "index": 0, "label": "Deploy", "value": "deploy", "terminal": true },
  "closed": true,
  "files": [],
  "metadata": { "service": "web", "release": "2026.10.12" },
  "update": {
    "update_id": 815000104,
    "callback_query": {
      "id": "4382109876543210002",
      "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
      "message": {
        "message_id": 101,
        "from": { "id": 1000000001, "is_bot": true, "first_name": "Ops" },
        "chat": { "id": 123456789, "first_name": "Alice", "type": "private" },
        "date": 1791783000,
        "text": "Deploy web to production?",
        "reply_markup": {
          "inline_keyboard": [
            [
              { "text": "Deploy", "callback_data": "h:o77TvIfliXvs:1:0" },
              { "text": "Cancel", "callback_data": "h:o77TvIfliXvs:1:1" }
            ]
          ]
        }
      },
      "chat_instance": "-5214398765432100001",
      "data": "h:o77TvIfliXvs:1:0"
    }
  }
}
```

#### `member`

Alice adds the bot itself (`scope: "bot"`) to the supergroup. A `chat_member` update, about
another user, gives `scope: "user"`.

```json
{
  "id": "ops:815000105",
  "type": "member",
  "bot": "ops",
  "updateId": 815000105,
  "receivedAt": "2026-10-12T05:30:03.144Z",
  "chat": { "id": -1001234567890, "title": "Ops team", "type": "supergroup", "is_forum": true },
  "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
  "scope": "bot",
  "member": { "id": 1000000001, "is_bot": true, "first_name": "Ops" },
  "oldStatus": "left",
  "newStatus": "member",
  "change": {
    "chat": {
      "id": -1001234567890,
      "title": "Ops team",
      "type": "supergroup",
      "is_forum": true
    },
    "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
    "date": 1791783005,
    "old_chat_member": {
      "status": "left",
      "user": { "id": 1000000001, "is_bot": true, "first_name": "Ops" }
    },
    "new_chat_member": {
      "status": "member",
      "user": { "id": 1000000001, "is_bot": true, "first_name": "Ops" }
    }
  },
  "update": {
    "update_id": 815000105,
    "my_chat_member": {
      "chat": {
        "id": -1001234567890,
        "title": "Ops team",
        "type": "supergroup",
        "is_forum": true
      },
      "from": { "id": 123456789, "is_bot": false, "first_name": "Alice" },
      "date": 1791783005,
      "old_chat_member": {
        "status": "left",
        "user": { "id": 1000000001, "is_bot": true, "first_name": "Ops" }
      },
      "new_chat_member": {
        "status": "member",
        "user": { "id": 1000000001, "is_bot": true, "first_name": "Ops" }
      }
    }
  }
}
```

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

### Answer within `deliveryTimeoutMs`

The hub waits at most `deliveryTimeoutMs` for the answer to a delivery: 10 seconds by default
(`options` in the [configuration](configuration.md#reference)). The SDK handlers answer only when
`onEvent` has finished, so `onEvent` must finish within that time. When the answer comes later, or
not at all, the hub counts the attempt as failed, even if the app went on and did the work:

- **the event comes again** (at-least-once delivery). The hub retries after about 2 s, 4 s, 8 s…
  (`retryBaseMs`, doubled at each attempt up to `retryMaxMs`, ±20%), and after
  `maxDeliveryAttempts` attempts (40) the event becomes a dead letter;
- **the chat's later events wait**. The hub delivers the events of one app, bot and chat one at a
  time and in order, so they stay queued until this event is acknowledged or becomes a dead
  letter. With the default settings, an event whose handler is always too slow holds its chat for
  about 7 h 54 min: 7 h 47 min of retry delays and forty timeouts of 10 seconds.

Keep the handler short. Work that can take longer, such as Telegram calls, an external API or a
slow query, belongs in the background.

### Answering at once and processing in the background

The pattern that fits both the time limit and at-least-once delivery:

1. verify the delivery (the SDK handlers do it);
2. deduplicate on `event.id`, which stays the same across the deliveries of one update;
3. answer 200 at once;
4. process the event in the background.

```ts
import { createServer } from "node:http";
import { memoryIdempotencyStore, nodeHandler, runOnce, type HubEvent } from "@adilnouiri/telegram-hub-sdk";

const handled = memoryIdempotencyStore();

createServer(nodeHandler({ signingSecret }, (event) => {
  // Not awaited: the handler answers 200 as soon as this function returns.
  void runOnce(handled, event.id, () => handleEvent(event)).catch((error) => console.error("event failed", event.id, error));
})).listen(3000);

async function handleEvent(event: HubEvent): Promise<void> {
  // the slow work: Telegram calls, database writes, external APIs
}
```

Once the app has answered 200, the hub does not send the event again. An event whose background
processing fails, or is cut short by a restart, is then lost unless the app kept it. When losing
an event matters, store it before answering: insert it into the app's own database, in a table
with a unique key on `event.id` so that a redelivery inserts nothing, answer 200, and let a worker
process the stored events. `memoryIdempotencyStore` only deduplicates within one running process
(see [above](#at-least-once-delivery-idempotency)).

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

### Prompt request body

`POST /v1/bots/<bot>/prompts` takes this JSON body, and `hub.prompt()` sends the same fields. An
example with every field:

```json
{
  "chatId": -1001234567890,
  "threadId": 42,
  "text": "Deploy <b>web</b> to production?",
  "parseMode": "HTML",
  "options": [
    [{ "label": "Deploy", "value": "deploy", "terminal": true, "role": "admin" }, { "label": "Cancel", "value": "cancel", "terminal": true }],
    [{ "label": "Changelog", "url": "https://example.com/changelog" }]
  ],
  "mode": "persistent",
  "ttlSeconds": 3600,
  "role": "ops",
  "silent": true,
  "replyToMessageId": 3071,
  "metadata": { "service": "web", "release": "2026.10.12" }
}
```

A text prompt gives `input` instead of `options`:

```json
{ "chatId": 123456789, "text": "Which version should go out?", "input": { "placeholder": "for example 2026.10.12" }, "ttlSeconds": 900 }
```

| field | required | meaning |
|---|---|---|
| `chatId` or `group` | exactly one | the chat: a chat id (a decimal string counts as the number), or the key of a [named group](#sending-to-a-named-group); the chat must pass the bot's access lists (403) |
| `text` | yes | the message text; empty or whitespace-only text is refused |
| `options` or `input` | exactly one | `options`: the buttons, as a list (one button per row) or a list of rows, 100 at most; `input: { placeholder? }`: ask for a free-text reply (ForceReply), with the placeholder cut to 64 characters |
| `parseMode` | no | `"HTML"`, `"MarkdownV2"` or `"Markdown"`; plain text without it |
| `threadId` | no | forum topic (`message_thread_id`) |
| `mode` | no | `"once"` (default): the first answer closes the prompt; `"persistent"`: it stays open until a terminal option, `closePrompt` or the TTL |
| `ttlSeconds` | no | lifetime in seconds: `options.promptTtlSeconds` by default (24 hours); a value above `options.maxPromptTtlSeconds` (7 days) is reduced to it |
| `role` | no | a role of the bot (`roles` in the configuration) that the user needs to answer at all |
| `silent` | no | `true` sends the message without a notification (`disable_notification`) |
| `replyToMessageId` | no | the prompt replies to this message |
| `metadata` | no | any JSON value, returned unchanged in every `answer` event |

An option is `{ label, value?, terminal?, role?, url? }`: `label` is the button text (not empty);
`value` is what the `answer` event reports (the label by default); `terminal: true` closes a
persistent prompt; `role` adds a role requirement for that button; `url` makes a link button,
which produces no event. An unknown role, an empty label or an invalid `mode` is refused (400), and
so is a prompt from an app without a `deliveryUrl`, since that app could not receive the answers.

The response gives the prompt's id, its message and its expiry:

```json
{ "ok": true, "result": { "promptId": "2D8glHLESaDJ", "messageId": 100, "chatId": -1001234567890, "expiresAt": "2026-10-12T07:01:00.672Z" } }
```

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
import { createTelegramHub, type TelegramHub } from "@adilnouiri/telegram-hub-sdk";
export const TELEGRAM_HUB = Symbol("TELEGRAM_HUB");
export const telegramHubProvider = {
  provide: TELEGRAM_HUB,
  useFactory: (): TelegramHub =>
    createTelegramHub({ url: process.env.HUB_URL!, appKey: process.env.HUB_APP_KEY!, signingSecret: process.env.HUB_SIGNING_SECRET!, bot: "ops" }),
};

// telegram-events.controller.ts
import { Controller, HttpCode, Inject, Post, Req, UnauthorizedException, type RawBodyRequest } from "@nestjs/common";
import type { Request } from "express";
import { HubSignatureError, type HubEvent, type TelegramHub } from "@adilnouiri/telegram-hub-sdk";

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
loads it with `require()` on Node 26 (the repository's `packaging` test checks this). On the TypeScript side,
use `"module": "nodenext"` so that importing an ESM package from CommonJS is accepted.

## HTTP API

Authentication: `Authorization: Bearer <app key>`. Responses use the Bot API format:
`{ "ok": true, "result": … }` or `{ "ok": false, "error_code": 400, "description": "…", "parameters": { "retry_after": 3 } }`.

| method and path | purpose |
|---|---|
| `POST /v1/bots/<bot>/<method>` | Bot API call (JSON, or `multipart/form-data` to upload a file: see [Uploading files](#uploading-files)); allowed methods: `sendMessage`, `editMessageText`, `editMessageCaption`, `editMessageReplyMarkup`, `editMessageMedia`, `answerCallbackQuery`, `sendPhoto`, `sendDocument`, `sendVideo`, `sendAudio`, `sendVoice`, `sendAnimation`, `sendMediaGroup`, `sendLocation`, `sendChatAction`, `copyMessage`, `forwardMessage`, `deleteMessage`, `pinChatMessage`, `unpinChatMessage`, `getChat`, plus `options.extraMethods` |
| `POST /v1/bots/<bot>/prompts` | create a prompt (body: [Prompt request body](#prompt-request-body)) |
| `GET /v1/prompts/<id>` | state of one of the app's prompts |
| `PATCH /v1/prompts/<id>` | `{ text?, parseMode?, options? }` |
| `POST /v1/prompts/<id>/close` | `{ text?, parseMode? }` |
| `POST /v1/bots/<bot>/broadcasts` | `{ chatIds, params, method? }` |
| `GET /v1/broadcasts/<id>` | result per chat |
| `GET /v1/bots/<bot>/files/<file_id>` | file content (`application/octet-stream`), 20 MB max |
| `GET /v1/bots/<bot>/status` | the bot's state, for a diagnostics page ([Bot status](#bot-status)) |
| `POST /v1/alerts` | `{ text, key?, image? }` (JSON, or `multipart/form-data` to upload the image): an alert in the hub's alert chat, without any bot permission ([Alerts](#alerts)) |

Codes: 400 invalid request (empty text, `callback_data` outside the prefix or longer than 64 bytes…),
401 missing or wrong key, 403 bot, method or chat not allowed (a `chat_id`, `from_chat_id` or
`reply_parameters.chat_id` outside the bot's [access lists](configuration.md#access-control)),
404 unknown, 409 prompt already closed, 413 body or file too large, 429 rate limit (with
`retry_after`), 500 internal error, 502 Telegram answered with a server error, 503 not sent: refused
before any Bot API call (today only `POST /v1/alerts` without an alert chat in the hub
configuration), 504 the Bot API call got no usable answer (network error or timeout). Telegram's 4xx
errors are returned with their code and description.

After a 503, nothing was sent: an app may send again. After a 500, 502 or 504, the message may have
been sent: sending it again can post it twice. A plain text the hub splits can also fail, with any
code, after its first parts were sent.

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

When the group gives the bot a forum topic (`threads` in the configuration, or the topic the hub
created for the bot, see [One topic per bot](configuration.md#one-topic-per-bot)), a message sent
to the group's chat without `message_thread_id` (or `threadId` for a prompt) goes to the bot's
topic. This applies to every sending method, to prompts and to broadcasts, whether the app names
the chat by its id or by the group key. A `message_thread_id` given by the app always wins.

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

- The whole body may be up to 50 MiB (52,428,800 bytes), Telegram's upload limit for files other
  than photos. Telegram counts the whole form too (measured on 2026-12-19), so a file of exactly
  50 MiB never passes: keep the file at least 64 KiB smaller, which leaves room for the caption, the
  buttons and the form itself. Telegram also refuses a photo above 10 MB. Every other request keeps the 1 MB JSON limit, and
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
the call fails like a Bot API call (504, or Telegram's own error code).

### Alerts

`POST /v1/alerts` (`hub.alert()`) posts a message to the hub's alert chat, the `alerts` destination
of the [configuration](configuration.md#reference), so that the alerts of every app land in one chat
or topic and no app needs to know its chat id. Any app with a valid key can call it: the hub sends
the message with its alert bot, which the app does not need in its `bots`.

```bash
curl -X POST https://hub.example.com/v1/alerts \
  -H "authorization: Bearer $HUB_APP_KEY" -H "content-type: application/json" \
  -d '{ "text": "Nightly backup failed: disk full", "key": "backup:nightly" }'
```

```ts
const { sent } = await hub.alert({ text: "Nightly backup failed: disk full", key: "backup:nightly" });
```

| field | required | meaning |
|---|---|---|
| `text` | yes | 1 to 3500 characters once leading and trailing whitespace is removed; sent as plain text, without `parse_mode` |
| `key` | no | 1 to 64 characters among `A-Z`, `a-z`, `0-9`, `:`, `.`, `_` and `-`; alerts of the same app with the same key within 10 minutes are collapsed into the first one. Without a key, the hub uses a hash of the text and of the image, so only the same text with the same image is collapsed |
| `image` | no | a photo to send with the alert: an `http` or `https` URL of at most 2048 characters that Telegram downloads itself, or, in a `multipart/form-data` body, a file of at most 10 MB (Telegram's limit for a photo) in the `image` field. The hub sends it with `sendPhoto` and the text as its caption, so `[<app>] <text>` must then fit in 1024 characters |

With an image:

```bash
curl -X POST https://hub.example.com/v1/alerts \
  -H "authorization: Bearer $HUB_APP_KEY" -H "content-type: application/json" \
  -d '{ "text": "TikTok draft ready: set this cover", "image": "https://cdn.example.com/cover.jpg" }'

curl -X POST https://hub.example.com/v1/alerts -H "authorization: Bearer $HUB_APP_KEY" \
  -F text="TikTok draft ready: set this cover" -F image=@cover.jpg
```

```ts
await hub.alert({ text: "TikTok draft ready: set this cover", image: "https://cdn.example.com/cover.jpg" });
await hub.alert({ text: "TikTok draft ready: set this cover", image: { data: await readFile("cover.jpg"), filename: "cover.jpg" } });
```

- The hub posts `[<app>] <text>`, where `<app>` is the calling app's name in the configuration. The
  message goes through the hub's queue as one of the hub's own jobs, like the hub's own alerts. An
  alert that Telegram refuses, or that is dead-lettered after its retries, raises no other alert,
  which would go to the same chat and fail the same way: `/healthz` answers 503 instead, until a
  later message reaches the alert chat or 24 hours have passed ([Administration](#administration)).
- An uploaded image is kept in the queued job until it is sent, so a retry after a restart still
  has it, and dropped from the job once sent; `GET /admin/jobs?payload=true` shows its size, not
  its content. When Telegram refuses the
  image for good (an unreachable URL, a file that is not a photo), the hub sends the text alone,
  followed by Telegram's reason, so the alert still reaches the chat.
- The answer is `{ "ok": true, "result": { "sent": true } }` when the alert was queued, or
  `"sent": false` when an alert with the same key was posted less than 10 minutes earlier.
  `"sent": true` means the message is queued, not yet delivered by Telegram.
- Keys belong to the app that sends them: an app cannot collapse the alerts of another app, nor
  the hub's own alerts.
- The hub counts the 10 minutes in memory: after a restart, the next alert with a given key is
  posted even when one was posted just before.
- Errors: 400 for a missing, empty or too long `text` (1024 characters with the prefix when there
  is an image), an invalid `key` or an invalid or empty `image`, 413 for an image file above
  10 MB, 401 for a missing or wrong app key, and 503 when the hub configuration has no `alerts`.

### Administration

`Authorization: Bearer $HUB_ADMIN_KEY`.

| path | purpose |
|---|---|
| `GET /healthz` | no authentication; also checks the database. `200 {"ok":true}`, or `503 {"ok":false,"description":...}` with a short reason: once a bot's Bot API calls have failed for 10 minutes or more (`getUpdates` in polling, the `getWebhookInfo` check every 5 minutes in webhook mode), `/admin/metrics` shows which bot and its last error; and while a message to the alert chat (a hub alert or an app's `POST /v1/alerts`) was refused by Telegram or dead-lettered in the last 24 hours and no message has reached the alert chat since, `GET /admin/jobs?app=_hub&status=failed` (or `status=dead`) lists them. The 503 ends as soon as a later message reaches the alert chat (a new alert, or a dead one replayed with `tg-hub replay --app _hub`), or 24 hours after the last failure; an alert chat that keeps refusing keeps it |
| `GET /admin/metrics` | counters, queue depth by state, last error and last update per bot, memory |
| `GET /admin/bots` | `getMe` and `getWebhookInfo` of each bot |
| `POST /admin/bots/<bot>/webhook` | (re)register the webhook (`setWebhook`) |
| `DELETE /admin/bots/<bot>/webhook?drop_pending_updates=true` | delete the webhook; for a bot in webhook mode, the hub's next webhook check (within 5 minutes) sets it again and raises an alert |
| `POST /admin/bots/<bot>/commands` | publish the described commands (`setMyCommands`) |
| `GET /admin/jobs?status=dead&app=<app>&limit=50&payload=true` | jobs by state (`pending`, `done`, `failed`, `dead`); content only with `payload=true` |
| `POST /admin/jobs/replay` | `{ "id": 12 }`, `{ "app": "ops-api" }` or `{}` (all dead letters) |
| `GET /admin/groups` | the declared groups with the state of their bots, and the groups and channels each bot is in (see below) |
| `POST /admin/bots/<bot>/groups/<group>/link` | `{ "admin": ["delete_messages", "pin_messages"] }` (optional): a single-use `startgroup` link that adds the bot to a group and links it to `<group>`; answers `{ url, expiresAt }` |
| `POST /admin/bots/<bot>/groups/<group>/topic` | `{ "name": "Ops" }` (optional, 1 to 128 characters; the bot's name by default): creates the bot's forum topic in the group's chat (`createForumTopic` with the bot's token) and answers `{ group, chatId, thread }`; 409 when the bot already has a topic there or one is being created, or while the group's chat is not known; Telegram's refusal is passed on with its code |
| `POST /admin/bots/<bot>/groups/<group>/leave` | the bot leaves the group's chat (`leaveChat`); 409 while the group's chat is not known |

The `tg-hub` CLI wraps these calls (`HUB_URL`, `HUB_ADMIN_KEY`): `tg-hub bots`,
`tg-hub webhook set ops`, `tg-hub queue`, `tg-hub replay --app ops-api`, `tg-hub metrics`,
`tg-hub groups`, `tg-hub groups add-link ops client --admin delete_messages+pin_messages`,
`tg-hub groups add-topic ops client --name Ops`, `tg-hub groups leave ops client`. How links work:
[configuration.md](configuration.md#adding-a-bot-to-a-group-and-learning-its-chat-id); how topics
are created: [configuration.md](configuration.md#topics-the-hub-creates).

`GET /admin/groups` answers:

```json
{
  "groups": [
    {
      "key": "client", "title": "Client", "chatId": -1001234567890, "chatIdSource": "config",
      "bots": [
        { "bot": "ops", "expected": true, "thread": 12, "threadSource": "stored", "status": "administrator", "rights": ["can_manage_topics"], "changedAt": "2026-10-09T08:00:00.000Z" },
        { "bot": "client_notify", "expected": true, "thread": null, "threadSource": null, "threadError": "the bot is not an administrator with the manage_topics right", "status": "member", "rights": null, "changedAt": "2026-10-09T08:05:00.000Z" }
      ]
    },
    { "key": "venture", "chatId": null, "chatIdSource": null, "bots": [{ "bot": "ops", "expected": true, "thread": null, "threadSource": null, "status": "unknown" }] }
  ],
  "chats": {
    "ops": [
      { "chatId": -1001234567890, "title": "Client", "type": "supergroup", "status": "administrator", "rights": ["can_manage_topics"], "changedAt": "2026-10-09T08:00:00.000Z", "group": "client" }
    ],
    "client_notify": [
      { "chatId": -1001234567890, "title": "Client", "type": "supergroup", "status": "member", "rights": null, "changedAt": "2026-10-09T08:05:00.000Z", "group": "client" }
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
`thread` is the bot's forum topic in the group, or `null` when it has none; `threadSource` is
`config` (a `threads` entry), `stored` (a topic the hub created, see
[Topics the hub creates](configuration.md#topics-the-hub-creates)) or `null`. `threadError` appears
when the bot has no topic and the hub's last attempt to create one failed or was interrupted, with
the reason.
`tg-hub groups` prints this JSON, then the `threads` settings that would keep the stored topics in
the configuration.

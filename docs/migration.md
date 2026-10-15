# Migrating an existing bot

Common principle: **the token moves into the hub** and stays nowhere else; the app's
Telegram code (bot library, polling loop, webhook route) is replaced by
the SDK; the app receives signed events instead of raw updates.

Common steps:

1. Declare the bot in the hub config (`tokenEnv`), with `access.chats` = the allow-list
   that the app used to apply itself.
2. Declare the app: `tg-hub new-key`, `keySha256`, `bots`, and if it receives anything,
   `deliveryUrl` + `signingSecretEnv`.
3. Start the hub: it takes control of the bot (`setWebhook` or `deleteWebhook` + polling).
   **Stop the old consumer first** (or at the same time), otherwise the two compete for the
   updates: `409 Conflict` on the polling side, or the webhook gets replaced.
4. Remove the token from the app's environment, then revoke/replace it in @BotFather
   if it has been shared (see [rotations](deployment.md#rotations)).

## 1. Send-only notifier

Typical situation: a component sends notifications with another bot's token, copied
into its own configuration.

Hub config:

```json
"apps": { "notifier": { "keySha256": "<hash>", "bots": ["ops"] } }
```

Code (before: `fetch("https://api.telegram.org/bot" + TOKEN + "/sendMessage", …)` or a
bot library):

```ts
const hub = createTelegramHub({ url: process.env.HUB_URL!, appKey: process.env.HUB_APP_KEY!, bot: "ops" });
await hub.send({ chatId: Number(process.env.OPS_CHAT_ID), text: "Import finished: 1,204 rows", silent: true });
```

Gains: the token is no longer copied, rate limits are correctly shared between all
the bot's senders, and an empty text is refused (400) instead of being sent. For a list of
recipients, `hub.broadcast` goes through the queue with a result per chat.

## 2. Command bot in long polling (replicas in conflict)

Typical situation: a web service starts its own `getUpdates` loop at startup
(`onModuleInit` or equivalent) and answers about ten commands (`/status`, `/stats`,
`/revenue`…). As soon as the service goes to two replicas, the two loops step on each other
(`409 Conflict: terminated by other getUpdates request`) and commands are lost.

Hub config: one route per command, with a description for the bot's menu:

```json
"routes": [
  { "command": "status", "description": "Service status", "app": "ops-api" },
  { "command": "stats", "description": "Today's statistics", "app": "ops-api" },
  { "command": "revenue", "description": "Revenue", "app": "ops-api", "access": { "roles": ["admin"] } }
]
```

In the app: remove the polling loop and the bot library; expose a
`POST /telegram/events` route (see the NestJS example in [api.md](api.md#nestjs-no-nest-dependency-in-the-sdk)):

```ts
const handlers: Record<string, (event: CommandEvent) => Promise<string>> = {
  status: async () => renderStatus(),
  stats: async () => renderStats(),
  revenue: async (event) => renderRevenue(event.args),
};

async function onEvent(event: HubEvent) {
  if (event.type !== "command") return;
  const handler = handlers[event.command];
  if (handler) await hub.send({ chatId: event.chat!.id, text: await handler(event), threadId: event.threadId });
}
```

The service can then have N replicas: the hub is the only consumer of `getUpdates` (or of
the webhook) and delivers each command to **one** HTTP request, which the load balancer sends
to any replica. `setMyCommands` is done by the hub from the `description` values.

## 3. Human-in-the-loop bot by webhook, with buttons

Typical situation: a service exposes a public webhook route protected only by an
allow-list of `chat_id`s, uses long polling in development, and asks for
approvals through inline buttons (approve / reject an agent's action).

What changes:

- the public webhook route disappears from the app: only the hub receives webhooks, with
  `secret_token` verification; the allow-list becomes the bot's `access.chats`;
- local development no longer has a special mode: the local hub runs in polling
  (`HUB_TRANSPORT=polling`) with a separate test bot, never the production bot's token
  ([why](configuration.md#environment-variables)), and delivers to the local app
  (`deliveryUrl: http://localhost:3000/…`);
- the buttons become a **prompt**: no more `callback_data` to encode or
  `answerCallbackQuery` to call.

```ts
// before: sendMessage with inline_keyboard [{ text: "Approve", callback_data: "approve:" + runId }], then
// a callback_query handler that parses callback_data, checks the chat, answers the click, edits the message
const { promptId } = await hub.ask({
  chatId: OPERATOR_CHAT_ID,
  text: `The agent wants to run: ${escapeHtml(action.summary)}`,
  parseMode: "HTML",
  options: [{ label: "Approve", value: "approve" }, { label: "Reject", value: "reject" }],
  metadata: { runId },
  ttlSeconds: 3600,
});

// receiving
if (event.type === "answer") {
  const { runId } = event.metadata as { runId: string };
  await approvals.resolve(runId, event.option!.value, event.from!.id); // idempotent on event.id
}
```

The hub answers the click, appends the choice to the message, removes the buttons, refuses a second click
and a click after expiry. If the app prefers to keep its own buttons, declare a
`callbackPrefix` (`"agent"`) and send `callback_data: "agent:approve:<runId>"`: the clicks
arrive as `callback` events, to be acknowledged with `hub.answer(...)`.

## 4. Review bot with multi-step buttons and billable approval

Situation: a review bot for a client's scraping pipeline runs as a systemd service
(`Restart=always`) on a VPS, in long polling. A worker writes a notification to the database and then
asks the bot to send it: a rich message (quantities, unavailability rate, two download
links) with buttons:

- **Publish**: publishes the message to an external channel and moves the job to `approved`. **This
  click triggers billing of the client.**
- **Pick a contact**: adds a "CC: @someone" mention before publishing.
- **Remove CC**: removes the mention.
- **Reject**: job `rejected`, nothing is sent to the client.

A bug already encountered: a delivery script notified the bot without having written the message to
the database; "Pick a contact" re-read an empty field and produced messages reduced to "CC: @".

### With the hub

A **persistent prompt**, whose business state the app keeps:

```ts
async function publishForReview(job: Job) {
  const text = renderReview(job);           // quantities, rates, links
  if (!text.trim()) throw new Error(`job ${job.id}: nothing to review`); // the hub would refuse too (400)
  const prompt = await hub.prompt({
    chatId: REVIEW_CHAT_ID,
    text,
    parseMode: "HTML",
    mode: "persistent",
    ttlSeconds: 7 * 24 * 3600,
    metadata: { jobId: job.id },
    options: reviewButtons(job),
  });
  await db.jobs.update(job.id, { promptId: prompt.promptId });
}

function reviewButtons(job: Job) {
  return [
    [{ label: "Pick a contact", value: "pick" }, ...(job.cc ? [{ label: "Remove CC", value: "reset" }] : [])],
    [{ label: "Publish", value: "post", terminal: true, role: "admin" }, { label: "Reject", value: "reject", terminal: true }],
    [{ label: "Export CSV", url: job.csvUrl }, { label: "Export JSON", url: job.jsonUrl }],
  ];
}

async function onEvent(event: HubEvent) {
  if (event.type !== "answer") return;
  const { jobId } = event.metadata as { jobId: string };
  const job = await db.jobs.get(jobId);                  // the state comes from the database, never from the message
  if (event.kind === "text") {
    // reply to "Contact to put in copy?"
    const cc = event.text?.trim() ?? "";
    if (!/^@\w{3,}$/.test(cc)) {
      await hub.send({ chatId: event.chat!.id, text: "Invalid contact, nothing was changed." });
      return;
    }
    await db.jobs.update(jobId, { cc });
    await hub.updatePrompt(job.promptId, { text: renderReview({ ...job, cc }), options: reviewButtons({ ...job, cc }) });
    return;
  }
  switch (event.option?.value) {
    case "pick": {
      // choosing the contact: a second prompt (list of contacts) or an askText
      await hub.askText({ chatId: event.chat!.id, text: "Contact to put in copy?", placeholder: "@name", metadata: { jobId, step: "cc" } });
      break;
    }
    case "reset":
      await db.jobs.update(jobId, { cc: null });
      await hub.updatePrompt(job.promptId, { text: renderReview({ ...job, cc: null }), options: reviewButtons({ ...job, cc: null }) });
      break;
    case "post":
      // billing: only once, even if the event is delivered twice
      await db.transaction(async (tx) => {
        await tx.processedEvents.insert({ id: event.id });  // unique key: a duplicate fails here
        await tx.jobs.update(jobId, { status: "approved" });
        await tx.billing.record(jobId);
      });
      await publishExternally(job);
      break;
    case "reject":
      await db.jobs.update(jobId, { status: "rejected" });
      break;
  }
}
```

What the hub guarantees for this case:

- **Publish/Reject are terminal**: the first click closes the prompt in the same
  transaction that enqueues the event. A double click, two operators at the same time, or
  an update resent by Telegram produce **only one** `answer` event.
- **`event.id` is stable**: if the delivery is repeated (lost HTTP response), the app
  recognizes the duplicate through its uniqueness constraint; billing happens only once.
- **Up-to-date buttons**: after `updatePrompt`, a click on the old keyboard is refused, so the app
  does not receive an action that no longer matches the message being displayed.
- **Role**: only an `admin` of the bot can publish.
- **Empty messages refused**: the hub answers 400 to an empty text or one made of spaces. It cannot,
  however, guess that a text such as "CC: @" is incomplete: the real fix
  stays in the app (re-read the state from the database, validate before sending, refuse a
  notification whose message has not been written).

The worker no longer needs to "ask the bot": it calls `publishForReview` directly
(or the hub over HTTP) once the notification is written to the database, in that order.

### Running the hub on the same VPS

The hub replaces the bot's service. Two options, described in [deployment.md](deployment.md):

- **systemd** (as today): a `telegram-hub.service` unit with `Restart=always`,
  listening on `127.0.0.1:8080`, and the review app delivered on `http://127.0.0.1:<port>/events`;
  without a public domain, keep long polling (no `publicUrl`);
- **Docker**: same configuration, volume for `/data`.

Switch-over order: stop the old bot service, start the hub (it deletes any existing
webhook and takes over polling), start the review app with the app key, check with
`tg-hub metrics` then `tg-hub queue`.

## Checks after migration

- `tg-hub bots`: the webhook points to the hub (`url`), no recent error
  (`lastErrorMessage`), `pendingUpdateCount` close to 0.
- `tg-hub metrics`: `updatesReceived` increases, `updatesUnrouted` stays at 0 (otherwise a route
  is missing), no dead letters.
- `grep` for the token in the app's repository and environment: no occurrence left.

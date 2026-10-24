# Telegram Hub

A single gateway between Telegram and your projects. The hub owns the bots (tokens,
webhooks, polling), receives all updates, routes them to the right application and
sends messages on behalf of the applications. Each project integrates in a few
lines with the TypeScript SDK, without rewriting the bot handling every time.

```
 Telegram ──webhook / long polling──▶  Telegram Hub  ──signed events (HMAC)──▶  app A, app B…
          ◀──── Bot API (token) ─────  (one process, ◀──── /v1 API (app key) ───  (SDK)
                                         SQLite)
```

What the hub takes care of:

- **a single consumer per bot**: one webhook (or one polling loop) per bot, held by the
  hub. Applications can run on several replicas without a `409 Conflict`;
- **tokens stay in the hub**: an application only has an app key, which can be revoked and
  is limited to the bots assigned to it;
- **routing**: commands, `callback_data` prefixes, `/start <payload>` deep links,
  replies to a message sent by an app, chats and forum topics, the bot being added or removed;
- **reliable delivery**: persistent queue, HMAC signature, retries with exponential backoff,
  dead letters that can be inspected and replayed;
- **action messages** (human-in-the-loop): buttons whose every click goes back to the app that
  asked the question, editable in several steps, locked after a terminal action
  (a double click does not trigger a billable action twice);
- **Telegram limits respected** on the hub side (1 msg/s per chat, 20/min per group, ~30/s per bot)
  with handling of `429 retry_after`;
- **named groups**: groups known by a key (`client`, `venture`), to send to
  (`hub.send({ group: "client", text })`) and to route by, and a record of the groups and
  channels each bot is in, with its status and rights (`tg-hub groups`); a group with topics
  gives each bot its own topic, which the hub creates when the bot joins, where its messages go
  and from where it reads;
- **group administration from your machine** (`tg-group-admin`, a separate tool using your own
  Telegram account): create and delete groups, add, remove or move bots, and print the
  configuration lines for the hub.

Node.js provides what the hub needs: `node:http`, `node:sqlite`, `node:crypto`, `fetch`. The one
runtime dependency, `@sentry/node`, is loaded only when `SENTRY_DSN` is set, to send the hub's
errors to Sentry ([environment variables](docs/configuration.md#environment-variables)).
Configuration is JSON (no YAML dependency). `tg-group-admin`, which runs on your machine and is
never installed with the hub, has its own dependency: its MTProto library.

## Quick start in 5 minutes (local, long polling)

Prerequisites: Node.js 24 or later, a bot created with [@BotFather](https://t.me/BotFather).

```bash
git clone <this repository> telegram-hub && cd telegram-hub
npm ci && npm run build

# 1. a key for your app: keep the key for the app, put the hash in the config
node packages/cli/dist/main.js new-key
```

Create `hub.config.json` (the simplest case: an app that only sends):

```json
{
  "bots": { "notify": { "tokenEnv": "NOTIFY_BOT_TOKEN" } },
  "apps": { "billing": { "keySha256": "<keySha256 printed by new-key>", "bots": ["notify"] } }
}
```

Start the hub (without `publicUrl`, it uses long polling):

```bash
NOTIFY_BOT_TOKEN='123456789:<BotFather token>' npm start
```

From any project, after installing the SDK package
([docs/deployment.md](docs/deployment.md#installing-it-in-an-app)):

```ts
import { createTelegramHub } from "@adilnouiri/telegram-hub-sdk";

const hub = createTelegramHub({ url: "http://localhost:8080", appKey: process.env.HUB_APP_KEY!, bot: "notify" });
await hub.send({ chatId: 123456789, text: "Invoice 42 paid" });
```

To find your `chatId`: send a message to the bot, then read `chat.id` in the hub's debug logs
(`HUB_LOG_LEVEL=debug`) or in the event received by an app.

## Receiving commands and clicks

Add a delivery address and a signing secret to the app, and routes to the bot:

```json
{
  "bots": {
    "ops": {
      "tokenEnv": "OPS_BOT_TOKEN",
      "access": { "chats": [123456789] },
      "routes": [
        { "command": "status", "description": "Service status", "app": "ops-api" },
        { "app": "ops-api" }
      ]
    }
  },
  "apps": {
    "ops-api": {
      "keySha256": "<hash>",
      "bots": ["ops"],
      "deliveryUrl": "http://localhost:3000/telegram/events",
      "signingSecretEnv": "OPS_API_SIGNING_SECRET"
    }
  }
}
```

```ts
import { createServer } from "node:http";
import { createTelegramHub, nodeHandler } from "@adilnouiri/telegram-hub-sdk";

const hub = createTelegramHub({ url: process.env.HUB_URL!, appKey: process.env.HUB_APP_KEY!, bot: "ops" });

createServer(nodeHandler({ signingSecret: process.env.HUB_SIGNING_SECRET! }, async (event) => {
  if (event.type === "command" && event.command === "status") {
    await hub.send({ chatId: event.chat!.id, text: "All good" });
  }
  if (event.type === "command" && event.command === "deploy") {
    await hub.ask({ chatId: event.chat!.id, text: "Deploy?", options: ["Yes", "No"] });
  }
  if (event.type === "answer" && event.option?.label === "Yes") {
    // event.id is stable: use it as an idempotency key (delivery is "at least once")
  }
})).listen(3000);
```

Full example: [`examples/basic-app/app.ts`](examples/basic-app/app.ts) (commands, `ask`,
persistent action message). Express and `fetch` (`Request` → `Response`) adapters, NestJS
example: [docs/api.md](docs/api.md).

## Documentation

| Document | Contents |
|---|---|
| [docs/configuration.md](docs/configuration.md) | config file, routes and order of precedence, access control, named groups and their topics, adding a bot to a category and creating a category step by step, environment variables |
| [docs/api.md](docs/api.md) | SDK, `/v1` HTTP API, events, prompts, broadcast, files, alerts, admin, NestJS |
| [docs/architecture.md](docs/architecture.md) | design choices and verified Telegram facts (with sources) |
| [docs/deployment.md](docs/deployment.md) | VPS (Docker or systemd), Railway, installing and publishing the SDK package, rotation of tokens and keys |
| [docs/group-admin.md](docs/group-admin.md) | `tg-group-admin`: create and delete groups, add, remove and move bots with your own account |
| [docs/migration.md](docs/migration.md) | migrating an existing bot (notifier, polling command bot, HITL bot, review bot) |

## Security model

- **Bot tokens**: only in the hub's environment (`tokenEnv`), never in the config file
  or in the apps. The hub never writes them to the logs (they are always masked,
  including anything that looks like a token).
- **Incoming webhook**: Telegram sends `X-Telegram-Bot-Api-Secret-Token`; the hub compares it in
  constant time with a per-bot secret derived from `HUB_WEBHOOK_SECRET`. Without the right secret: 401.
- **App keys**: the hub only stores their SHA-256 (`keySha256`); comparison in constant
  time. Each app only uses the bots listed in its config, and can only call the allowed
  Bot API methods (never `setWebhook`, `getUpdates`, `getFile`, `logOut`…). The one exception is
  `POST /v1/alerts`: any app can post to the hub's alert chat, which the hub does with its own
  alert bot, prefixing the app's name and collapsing repeats of a key for 10 minutes.
- **Outgoing events**: signed with HMAC-SHA256 over `timestamp.body`; the SDK rejects a wrong
  signature or a timestamp outside the window (5 minutes by default, against replay).
- **Access control**: lists of chats and users per bot and per route, roles
  (for example only an `admin` can press "Publish"). What is refused is ignored and logged
  at debug level. A bot's chat list also limits the chats an app's call names: the recipient,
  the chat a forward or copy reads from, and the chat of a quoted message.
- **Buttons**: an app can only put prefixes routed to it in `callback_data`;
  the prefix `h` is reserved for hub prompts. Empty texts are refused (400).
- **Admin**: `/admin/*` requires `HUB_ADMIN_KEY` (disabled if the variable is absent).
- **Logs**: structured JSON; no token, no key, no message text at info level.

## Limits

- **A single instance** per SQLite file (a deliberate choice, see
  [architecture](docs/architecture.md#a-single-instance)). The apps, on the other hand, can be replicated freely.
- **At-least-once** delivery and ordering guaranteed **per app and per chat** only.
- Files are sent by URL, by `file_id`, or uploaded as `multipart/form-data` on `sendPhoto`,
  `sendVideo`, `sendDocument`, `sendAudio`, `sendVoice` and `sendAnimation`, **up to 50 MB** per
  request (Telegram's upload limit for bots, 10 MB for a photo). The hub holds several copies of
  an upload in memory while it handles it: one 50 MB upload took its RSS to about 490 MB
  ([deployment](docs/deployment.md#memory-and-footprint)). Downloads are limited to 20 MB (the
  `getFile` limit).
- Automatic splitting of long messages only applies to plain text (without
  `parse_mode` or `entities`).
- Measured footprint (Node 24.21, Linux x86-64, one bot in long polling against a fake local
  Bot API server, 5 `getUpdates` calls per second, without `SENTRY_DSN`): RSS of about 72 MB at
  startup, levelling off around 100 MB after a few minutes, JavaScript heap stable between 10
  and 12 MB. With `SENTRY_DSN` set, loading and starting `@sentry/node` adds about 55 MB of RSS
  and 14 MB of heap (the SDK measured on its own). Production `node_modules`: about 83 MB, all of
  it `@sentry/node` and the packages it depends on
  ([deployment](docs/deployment.md#memory-and-footprint)); Docker image = `node:24-slim` + about
  84 MB.
- Out of scope: payments, inline mode, Mini Apps, business accounts, and Claude Code Channels
  (which needs its own bot, separate from the hub).

## Roadmap

1. **First client**: the Telegram module of Claude HQ, for multi-account notifications
   (one shared bot, one app per account or one `chat`/`thread` per account).
2. Migration of existing bots (see [docs/migration.md](docs/migration.md)).

## Development

```bash
npm ci
npm run check   # typecheck + build + tests (node:test): the only gate, fails on the slightest problem
npm run dev     # runs the hub from the sources (HUB_CONFIG, tokens… in the environment)
```

The same `npm run check` runs on GitHub Actions once per pull request that is ready for
review (drafts run nothing, and documentation-only changes are skipped):
`.github/workflows/ci.yml` calls the shared `node-check.yml` workflow of the
`AdilNouiri/.github` repository.

Layout:

```
packages/sdk       client + receiver for the apps (no dependencies)
packages/gateway   the HTTP service (webhook, polling, routing, queue, prompts, admin)
packages/cli       tg-hub: keys, config checks, admin commands
examples/          minimal app and a full configuration (commented reference in docs/configuration.md)
docs/              documentation
```

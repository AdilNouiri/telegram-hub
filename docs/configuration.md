# Configuration

The hub reads a JSON file (`HUB_CONFIG`, `hub.config.json` by default) or the same
configuration directly from the `HUB_CONFIG_JSON` variable. The file contains **no
secret**: only names of environment variables and SHA-256 hashes, nothing else. It
can therefore be put under version control.

Every error is reported at startup with its path, all at once:

```
invalid hub configuration:
  - bots.ops.routes[0].command[0]: must match /^[a-z0-9_]{1,32}$/
  - bots.ops.routes[2].app: unknown app "ghost"
  - environment: missing variable(s): OPS_BOT_TOKEN
```

Offline check: `tg-hub check-config hub.config.json` (add `--skip-env` to
check only the structure, without the environment variables).

## Minimal case: an app that only sends

```json
{
  "bots": { "notify": { "tokenEnv": "NOTIFY_BOT_TOKEN" } },
  "apps": { "billing": { "keySha256": "<hash>", "bots": ["notify"] } }
}
```

## Reference

```jsonc
{
  "publicUrl": "https://hub.example.com",   // public HTTPS URL of the hub; required for webhook mode
  "transport": "webhook",                   // default for all bots: webhook if publicUrl is set, otherwise polling
  "bots": {
    "<bot>": {                              // [a-z0-9_-], 32 characters max; appears in URLs
      "tokenEnv": "OPS_BOT_TOKEN",          // variable that holds the BotFather token
      "transport": "polling",               // optional, overrides the default for this bot
      "topicIcon": "💡",                    // optional: one emoji of Telegram's free topic icons, for the topics the hub creates for the bot
      "access": {                           // optional: who can talk to the bot
        "chats": [111, -1001234567890],     //   allowed chats (private chat = the user's id)
        "users": [222],                     //   allowed users…
        "roles": ["admin"]                  //   …or members of these roles
      },
      "roles": { "admin": [111] },          // roles: name -> Telegram user ids
      "routes": [ /* see below, order matters */ ]
    }
  },
  "apps": {
    "<app>": {
      "keySha256": "<64 hex>",              // hash of the app key (tg-hub new-key)…
      "keyEnv": "APP_KEY",                  // …or the key itself in a variable (one or the other)
      "bots": ["ops"],                      // bots the app can use (sending and receiving)
      "deliveryUrl": "https://app/events",  // optional: where to deliver events
      "signingSecretEnv": "APP_SIGNING_SECRET" // required with deliveryUrl; shared HMAC secret (32+ chars)
    }
  },
  "groups": {                               // optional: Telegram groups known by a key (see "Named groups")
    "<group>": {                            // [a-z0-9_-], 32 characters max, like bot names
      "chatId": -1001234567890,             //   optional: the group's chat id, once known (negative)
      "title": "Client",                    //   optional: a label for people
      "bots": ["ops"],                      //   optional: the bots expected in the group
      "threads": { "ops": 7 }               //   optional: each bot's forum topic; the hub creates the missing ones (see "One topic per bot")
    }
  },
  "alerts": { "bot": "ops", "chatId": 111, "threadId": 7 }, // optional: where the hub reports its failures and posts the apps' alerts (POST /v1/alerts, see api.md)
  "options": {                              // everything is optional; default values:
    "maxDeliveryAttempts": 40,              // attempts before a dead letter (about 7 h 47 min of retries)
    "retryBaseMs": 2000,                    // first retry delay, doubled at each attempt (±20%)
    "retryMaxMs": 900000,                   // delay ceiling (15 min)
    "deliveryTimeoutMs": 10000,             // maximum time for one delivery to an app
    "promptTtlSeconds": 86400,              // default lifetime of a prompt
    "maxPromptTtlSeconds": 604800,          // ceiling (7 days)
    "maxDownloadBytes": 20971520,           // 20 MB, the getFile limit
    "retentionDays": 7,                     // history kept (deduplication, finished jobs, answers)
    "extraMethods": ["sendPoll"],           // additional Bot API methods allowed to apps
    "rateLimits": { "perChatPerSecond": 1, "perGroupPerMinute": 20, "globalPerSecond": 30, "maxWaitMs": 10000 }
  }
}
```

A complete configuration (several apps per bot, several bots per app, a
send-only app): [`examples/hub.config.example.json`](../examples/hub.config.example.json).

## Routes

A route associates **matching keys** with one or more apps. All the keys
present must match (logical AND). A route without keys catches everything.

| key | matches |
|---|---|
| `command` | a command (`/status`, `/status@mybot`), a name or a list of names, in lowercase |
| `description` | not a key: publishes the command in the bot's menu (`setMyCommands`) |
| `startPayload` | a `/start <payload>` deep link whose payload starts with this value |
| `callbackPrefix` | a click whose `callback_data` is `<prefix>` or starts with `<prefix>:` |
| `chat` | a chat id or a list |
| `group` | the chat of a [named group](#named-groups), or a list of group keys; a group whose chat is not known yet matches nothing |
| `thread` | a forum topic (`message_thread_id`) or a list |
| `update` | an update type: `message`, `edited_message`, `callback_query`, `my_chat_member`, `chat_member` |
| `access` | not a key: the route's access condition (`chats`, `users`, `roles`) |
| `app` | the destination app, or a list of apps (each one receives the event) |

### Order of precedence

For each update, the first rule that applies wins:

1. **The bot's `access`**: a chat or a user outside the list is ignored (logged at debug level).
2. **Hub prompts**: a click on a prompt button (`callback_data` starting with `h:…`) or a
   reply to an open text prompt goes to the app that created the prompt.
3. **Reply to an app's message**: a message (other than a command) that replies to a message sent
   by an app through the hub goes back to that app (`replyToMessageId` in the event), as long as
   the sent message is less than `retentionDays` days old. A command that replies to such a
   message goes through the routes like any command; when a route delivers it to the app that sent
   the message, that app's `command` event carries `replyToMessageId` too.
4. **Routes**, in file order. If the first matching route has an `access` that
   the update does not satisfy, the update is ignored: it does not "fall through" to the next route.
   In a group that gives the bot a forum topic ([One topic per bot](#one-topic-per-bot)), a message
   posted outside that topic is ignored before the routes.
5. Nothing matches: ignored (logged at debug level). An ignored click still receives an
   `answerCallbackQuery`, otherwise the button stays in the loading state for the user.

So put specific routes before general ones, and the catch-all route
(`{ "app": "…" }`) last.

Before these rules, the hub records the bot's own membership changes (see
[Named groups](#named-groups)), and may start creating the bot's forum topic
([Topics the hub creates](#topics-the-hub-creates)). Neither changes where the update goes. A
`/start@bot <token>` in a group whose token comes from `tg-hub groups add-link` links the group
and reaches no app, whatever the access lists say.

### Access control

- `access.chats` limits the chat; `access.users` and `access.roles` limit the user
  (being in either list is enough). If both are present, both conditions
  apply.
- The same bot `access` limits **sends**: an app can only write to the listed chats
  (and to the private conversations of the listed users). A chat id can be a number or a
  decimal string such as `"-1001234567890"`, as an app reads it from an environment variable:
  the hub turns the string into a number before this check and before sending. An `@username`
  never matches the lists, so a bot that has access lists refuses it (403).
- The same check applies to the other chats a call names, which an app could otherwise use to
  read from a chat outside the lists: `from_chat_id`, the chat that `forwardMessage` and
  `copyMessage` take the message from (Telegram returns the sent message to the app), and
  `reply_parameters.chat_id`, the chat of a message that a reply quotes. A chat outside the lists
  is refused with a 403, as for `chat_id`.
- Prompt buttons can require a role (`role` on the option or on the prompt): useful
  to reserve a billable action for an administrator.

### The apps' `callback_data`

An app that sends its own buttons must prefix `callback_data` with a `callbackPrefix`
routed to it (`"rv:approve:42"`); the hub refuses the others (400) and data longer than
64 bytes (a Telegram limit). The prefix `h` is reserved for hub prompts.

## Named groups

`groups` gives a Telegram group a key, such as `client` or `venture`, and lists the bots
expected in it:

```json
"groups": {
  "client": { "chatId": -1001234567890, "title": "Client", "bots": ["client_bot"] },
  "venture": { "title": "Venture", "bots": ["venture_ops", "venture_alerts"] }
}
```

The hub records which groups, supergroups and channels each bot is in, from the
`my_chat_member` updates Telegram sends when the bot is added, promoted, restricted or removed:
the chat id, title and type, the bot's status and administrator rights, and the date of the change.
It records them before any access check, because a group that is being set up is not in any
access list yet. Private chats are not recorded. `tg-hub groups` (`GET /admin/groups`) shows
each declared group with the state of its expected bots, and every chat each bot is in. A bot
that the hub has not seen join a group since it started recording shows the status `unknown`.

Apps send to a group by its key instead of its chat id (`hub.send({ group: "client", text })`,
or `"group": "client"` instead of `chat_id` in the HTTP API, see [api.md](api.md#sending-to-a-named-group)),
and routes match a group by its key (`{ "group": "client", "app": "client-api" }`). The hub
replaces the key by the group's chat id, then applies the usual checks.

Declaring a group gives no access to it: when a bot has `access.chats`, the group's chat id must
be in that list for the bot to receive its updates or send to it.

### Adding a bot to a group and learning its chat id

The Bot API cannot create a group or add a bot to one; a person does it in Telegram. The hub
makes that one tap:

```bash
tg-hub groups add-link client_bot client --admin delete_messages+pin_messages
```

prints a link `https://t.me/<bot username>?startgroup=<token>&admin=delete_messages+pin_messages`.
Opening it in Telegram lets you pick a group, adds the bot to it (as an administrator with those
rights when `--admin` is given), and Telegram then sends `/start@<bot username> <token>` in that
group. When the hub receives it, it links the group key to that chat: from then on, the group's
chat id is known even without `chatId` in the configuration. The token is random, works once and
expires after 24 hours. The `admin` values are the ones Telegram documents for bot links:
`change_info`, `post_messages`, `edit_messages`, `delete_messages`, `restrict_members`,
`invite_users`, `pin_messages`, `manage_topics`, `promote_members`, `manage_video_chats`,
`anonymous`, `manage_chat`, `post_stories`, `edit_stories`, `delete_stories`,
`manage_direct_messages`, `manage_tags` (https://core.telegram.org/api/links#bot-links).

For a group with topics, ask for `manage_topics`: it is the right the hub needs to create the bot's
topic when the `/start` arrives ([Topics the hub creates](#topics-the-hub-creates)).

```bash
tg-hub groups add-link client_notify venture --admin manage_topics
```

A bot that is not in the group yet joins as an administrator with that right only. `add-link`
does not add the right by itself: when it issues the link, the hub cannot know which group the
person will pick, nor whether that group has topics.

- A configured `chatId` always wins over a linked chat. `tg-hub groups` shows where the chat id
  comes from (`chatIdSource`: `config` or `link`), and `linkedChatId` when a link points
  elsewhere than the configured chat.
- The link lives in the hub's database. Copy the chat id into `chatId` (and into the bot's
  `access.chats` when it has one) to keep it across a database loss and to make it visible in
  the configuration.
- `tg-hub groups leave <bot> <group>` makes the bot leave the group's chat (`leaveChat`). Creating
  or deleting a group, and adding, removing or moving a bot as a person, are done in Telegram, or
  from your machine with `tg-group-admin`, which uses your own account
  ([group-admin.md](group-admin.md)).
- When Telegram turns a basic group into a supergroup (for example when topics are enabled), the
  chat id changes (`migrate_to_chat_id`). The hub does not follow that change: update `chatId`, or
  link the group again with a new `add-link`.

### One topic per bot

A supergroup with topics turned on (a forum) can give each of its bots a topic of its own: the
group then works like a folder, with one topic per project. The hub creates each bot's topic by
itself ([Topics the hub creates](#topics-the-hub-creates)). `threads` sets it in the configuration
instead: it maps a bot of the group (listed in `bots`) to the id of its topic, the
`message_thread_id`:

```json
"groups": {
  "venture": { "chatId": -1001234567890, "title": "Venture", "bots": ["studio", "agents"], "threads": { "studio": 3, "agents": 5 } }
}
```

A bot's topic is its `threads` entry when it has one, otherwise the topic the hub created for it in
the group's chat. Everything below applies to both.

- **Sending**: a message the bot sends to the group's chat without a topic goes to the bot's
  topic, so an app needs no topic setting of its own. A topic given by the app wins
  ([api.md](api.md#sending-to-a-named-group)).
- **Receiving**: the bot takes the group's messages only from its topic. A message, or the edit of
  one, posted in another topic or in General is ignored before the routes. Button clicks, answers
  to prompts and replies to a message an app sent through the hub are not filtered: they belong to
  that message, wherever it is.
- **Privacy mode**: by default a bot in a group receives only the commands addressed to it, the
  replies to its messages and the service messages; a bot that is an administrator of the group
  receives every message (https://core.telegram.org/bots/features#privacy-mode). Make the bot an
  administrator when its app reads plain text; it needs no right to post. The topic filter then
  keeps the other topics' messages away from it.
- **The topic's id**, for a `threads` entry written by hand: it is the number after the chat in
  the link of a message in the topic, `https://t.me/c/<chat>/<topic>/<message>`.
- **Replies in a topic**: Telegram marks every message posted in a topic as a reply to the
  message that created the topic, so `reply_to_message.message_id` equals `message_thread_id`
  even when the person replied to nothing. An app that handles replies must not take that one for
  a reply.

#### Topics the hub creates

When a bot of a declared group is in the group's chat, the chat is a forum, the bot is an
administrator with the `manage_topics` right, and the bot has no topic there yet, the hub creates
the topic with the bot's own token (`createForumTopic`). It names the topic after the bot (its
Telegram name, `first_name` in `getMe`) and keeps the topic's id in its database. The bots of a
group are the ones its `bots` lists and the ones `tg-hub groups add-link` linked to it.

A bot with `topicIcon` (one emoji of Telegram's free topic icon set, such as `💡`, `🤖` or `🎬`)
gets that icon on the topics the hub creates for it. If the emoji is not in the set, or Telegram
cannot list the icons, the hub logs a warning (`topic icon not found`) and creates the topic
without an icon.

- **When**: when the add-link `/start` links the group to its chat, and when Telegram reports a
  change of the bot's own membership in the group's chat (`my_chat_member`): the bot is added,
  promoted to administrator, or given new rights. For a bot that is already in the group, run
  `tg-hub groups add-topic <bot> <group> [--name <name>]`
  (`POST /admin/bots/<bot>/groups/<group>/topic`): it creates the topic the same way, and refuses
  (409) when the bot already has one.
- **Once**: the hub records that it is creating the topic in the same transaction that takes the
  update, and calls Telegram after that transaction commits. An update that arrives while the call
  is running, or once the topic exists, creates nothing; the record is in the database, so this
  also holds across restarts. If the hub stops while the call is running, it cannot know whether
  Telegram created the topic, so it does not try again by itself; `tg-hub groups` says so in
  `threadError`. Look at the group in Telegram: if the topic is there, put its id in `threads`;
  otherwise `tg-hub groups add-topic` creates it.
- **Which chat**: a topic belongs to the chat it was created in, and the hub does not use it in
  another one. If the group's chat changes (a new link, a new `chatId`), the next link or
  membership change in the new chat creates a new topic there.
- **No topic**: a bot without the right, or a refusal from Telegram, leaves the bot without a
  topic. The hub logs a warning with the reason, posts nothing in the group, and `tg-hub groups`
  shows `"thread": null` with the reason in `threadError`. The next change of the bot's membership
  tries again, for example promoting it with `manage_topics`. A chat without topics gets no topic
  and no warning.
- **Status**: `tg-hub groups` shows each bot's `thread` and where it comes from, `threadSource`:
  `config` for a `threads` entry, `stored` for a topic the hub created, `null` when the bot has none.
- **Keeping the ids**: like linked chat ids, the created topics' ids live only in the hub's
  database. That database sits on the persistent disk (`HUB_DB_PATH`; a volume mounted on `/data`
  with the Docker image and on Railway, see [deployment.md](deployment.md)), so it survives
  restarts and redeploys, but not the loss of that disk. After the JSON, `tg-hub groups` prints,
  for each group whose topics are only in the database, the settings to paste into that group's
  entry in the configuration:

  ```
  groups.venture: topics kept only in the hub's database; to keep them in the configuration, set in groups.venture:
    "threads": {"studio":3,"agents":5}
  ```

  When a bot with a stored topic is not in the group's `bots`, the line starts with the `bots` list
  that includes it, since the configuration accepts a `threads` entry only for a listed bot.

### Category groups: step by step

A category is a supergroup with topics in which each project bot has its own topic. The commands
below use placeholders: the group key `venture`, the bots `client_notify`, `venture_ops` and
`venture_alerts` (their names in `bots` of the hub configuration), and the chat id
`-1001234567890`. `tg-hub` needs `HUB_URL` and `HUB_ADMIN_KEY`.

#### Add a project bot to a category

The bot is declared in `bots` of the configuration, and the category is declared in `groups`.

1. Issue a link that adds the bot as an administrator with the `manage_topics` right only:

   ```bash
   tg-hub groups add-link client_notify venture --admin manage_topics
   ```

2. Open the printed link in Telegram, pick the category group, and confirm adding the bot. The
   link works once, within 24 hours.
3. The hub then links the bot to the group and creates the bot's topic, named after the bot.
   Check it:

   ```bash
   tg-hub groups
   ```

   The bot appears under `venture` with a `thread` and `"threadSource": "stored"`. With
   `"thread": null`, `threadError` gives the reason.
4. Optional: paste the settings that `tg-hub groups` prints after the JSON into `groups.venture`
   of the configuration, to keep the topic if the hub's database is lost.

A bot whose app reads plain text receives every message of the group, since it is an
administrator ([privacy mode](#one-topic-per-bot)); the hub passes on only those of its topic. When
the bot has `access.chats`, the group's chat id must be in that list, as for any group.

For a bot that is already in the group, give it the `manage_topics` right in Telegram (the hub
then creates its topic, if the bot is in the group's `bots` or was linked with `add-link`), or
run:

```bash
tg-hub groups add-topic client_notify venture
```

#### Create a new category

1. Create the supergroup with topics turned on: in Telegram, create a group and turn on Topics
   in its settings; or, from your machine ([group-admin.md](group-admin.md)):

   ```bash
   tg-group-admin create venture "Venture" --topics
   ```

   Turning topics on in Telegram can turn a basic group into a supergroup, which changes its chat
   id, so link the bots only after this step.
2. Declare the group in the hub configuration, with the bots it will hold, then restart (or
   redeploy) the hub:

   ```json
   "groups": {
     "venture": { "title": "Venture", "bots": ["venture_ops", "venture_alerts"] }
   }
   ```

   `chatId` can stay out: the first link in step 3 teaches it to the hub. When
   `tg-group-admin create` printed the chat id, you can set `"chatId": -1001234567890` now.
3. Add each bot as in [Add a project bot to a category](#add-a-project-bot-to-a-category):

   ```bash
   tg-hub groups add-link venture_ops venture --admin manage_topics
   tg-hub groups add-link venture_alerts venture --admin manage_topics
   ```

   Open each link in Telegram and pick the new group. The first `/start` links the group to its
   chat, and each one creates that bot's topic.
4. Check with `tg-hub groups`: `venture` has a `chatId` (`"chatIdSource": "link"` when it was not
   configured) and each bot has a `thread`.
5. A bot of the group that has `access.chats` needs the chat id in that list: without it, the bot
   neither receives the group's messages nor sends there (its topic is created anyway). Optionally,
   also copy the chat id into `chatId` and the printed `threads` settings into `groups.venture`,
   to keep them if the hub's database is lost.

## Environment variables

| variable | purpose |
|---|---|
| `HUB_CONFIG` | path of the config file (default `hub.config.json`) |
| `HUB_CONFIG_JSON` | full configuration inline (takes precedence over `HUB_CONFIG`) |
| `HUB_DB_PATH` | SQLite file (default `data/hub.sqlite`) |
| `HUB_PORT` / `PORT` | HTTP port: `HUB_PORT`, otherwise `PORT` (the one platforms such as Railway inject), otherwise 8080. The Docker image sets `HUB_PORT=8080`, so `PORT` has no effect there |
| `HUB_HOST` | listening interface (default `0.0.0.0`) |
| `HUB_LOG_LEVEL` | `debug`, `info` (default), `warn`, `error` |
| `HUB_TRANSPORT` | forces `polling` or `webhook` for all bots (handy locally, with a test bot: see the warning below) |
| `HUB_ADMIN_KEY` | admin API key, 32+ characters; without it, `/admin` is disabled |
| `HUB_WEBHOOK_SECRET` | master secret (32+ chars) from which each bot's `secret_token` is derived; required in webhook mode |
| `HUB_TELEGRAM_API_URL` | Bot API URL (default `https://api.telegram.org`), for a local Bot API server |
| `SENTRY_DSN` | Sentry project that receives every error the hub logs, an uncaught exception, and a hub alert that could not be sent or was dead-lettered; without it, the SDK is not loaded and nothing is sent. Events carry no token, secret, message text, chat id or user, and no request headers or body. On Railway, `RAILWAY_GIT_COMMIT_SHA` becomes the event's release and `RAILWAY_ENVIRONMENT_NAME` its environment |
| *`tokenEnv`* | one token per bot |
| *`signingSecretEnv`* | one signing secret per app that receives events |
| *`keyEnv`* | an app's key, if it is not given by `keySha256` |

**Never poll with a production bot's token.** Before it polls, the hub calls `deleteWebhook`,
because `getUpdates` does not work while a webhook is set
(https://core.telegram.org/bots/api#getupdates). A local hub started with
`HUB_TRANSPORT=polling` and the token of a bot that a deployed hub serves by webhook therefore
deletes that bot's production webhook. The bot's updates (commands, button presses, replies) then
go to the local hub, or wait at Telegram once the local hub stops, and Telegram keeps them for 24
hours at most (https://core.telegram.org/bots/api#getting-updates). The deployed hub notices at its
next webhook check, within 5 minutes: it sets the webhook again and raises an alert, and from then
on the local hub's `getUpdates` fails with `409 Conflict`. For local work, create a separate test
bot in @BotFather and give the local hub that bot's token.

Node 26 reads a `.env` file without any dependency: `node --env-file=.env packages/gateway/dist/main.js`.

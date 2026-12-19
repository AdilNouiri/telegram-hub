# Architecture and design choices

## Overview

```
                  ┌─────────────────────── Telegram Hub (one Node.js process) ────────────────────────┐
 Telegram ──────▶ │ POST /telegram/<bot>/webhook ─┐                                                   │
  (webhook)       │                               ├─▶ ingest: dedup ─▶ routing ─▶ queue (SQLite) ─┐   │ ──▶ app A (signed POST)
 Telegram ◀────── │ getUpdates loop (polling) ────┘         │                                     ├──▶│ ──▶ app B
  (polling)       │                                         └─▶ prompts (clicks, answers)             │
                  │ /v1 (app key) ─▶ validation ─▶ rate limiter ─▶ Bot API                            │ ◀── apps (SDK)
                  │ /admin (admin key), /healthz, alerts                                              │
                  └───────────────────────────────────────────────────────────────────────────────────┘
```

Three npm workspaces packages, ESM, strict TypeScript:

- `packages/sdk`: client and receiver for the apps, **no dependencies**; it also carries the
  protocol (event types, signature) that the gateway imports: a single definition.
- `packages/gateway`: the service. Runtime dependencies: the SDK, and `@sentry/node`, which is
  loaded only when `SENTRY_DSN` is set. Node 26 provides `node:http`, `node:sqlite` (usable
  without any flag on Node 26: verified by running it), `node:crypto`, `fetch`.
- `packages/cli`: `tg-hub`.

The only development dependencies are `typescript` and `@types/node`. The tests use
`node:test`; Node runs the `.ts` sources directly (type stripping), and the `tsc` build
produces `dist/` for production and for the published SDK.

## Decisions

### JSON configuration

Zero dependencies (no YAML parser), validated by hand with messages that give the
path of each error, and all the errors at once. The file contains no secret
(variable names and hashes), hence `HUB_CONFIG_JSON` for platforms where it is simpler
to pass everything as a variable.

### One routing mechanism

A single ordered route table per bot, with combinable keys (`command`, `startPayload`,
`callbackPrefix`, `chat`, `thread`, `update`, plus `access`), instead of separate subsystems
for commands, buttons, deep links or member events. Two implicit rules
come before the table: hub prompts and replies to a message sent by
an app (the hub records the sending app of every message). The full order is in
[configuration.md](configuration.md#order-of-precedence) and is covered by the router tests.

### One prompt mechanism

A prompt is a message whose buttons the hub owns: `callback_data` is
`h:<id>:<version>:<index>` (at most 25 bytes, under the limit of 64). The `persistent` mode covers
multi-step flows (pick a contact, remove the CC, publish); `ask` (one click) and
`askText` (ForceReply) are simple presets. Clicks on a terminal option close
the prompt with an `UPDATE … WHERE status = 'open'` in the same transaction that enqueues
the event: of two clicks, only one gets through.

### One queue

A `jobs` table serves everything that must be retried: deliveries to apps (`deliver`) and
deferred Telegram sends (`send`: broadcast, alerts). An `order_key` (app+bot+chat for
deliveries, bot+chat for sends) guarantees that a job waits as long as an older job with the
same key is pending, including during its retries: the per-chat order is preserved. Retry:
exponential backoff `retryBaseMs × 2^(n-1)` capped at `retryMaxMs`, ±20% jitter, dead letter
after `maxDeliveryAttempts`. Telegram `429` responses reschedule the send after `retry_after`
without using up an attempt; permanent refusals (4xx) are marked `failed` without a retry
and reported to the `alerts` chat.

### Transactional ingestion

For each update: deduplication (`update_id`, then `callback_query.id`), routing, enqueueing,
in **one** SQLite transaction. The webhook only answers 200 after the commit: if the hub
goes down before that, Telegram resends the update and the deduplication absorbs any duplicate.
The Telegram calls that follow (answering the click, editing the message, creating a bot's forum
topic) happen after the commit, without delaying the webhook response. In polling mode, the offset
is only advanced after the commit.
An update that the hub cannot process (an internal error in routing or enqueueing) is
still marked as seen, the error is logged, exposed as the bot's last error
in `/admin/metrics` and reported to the `alerts` chat, and the webhook answers 200: Telegram
does not resend it in a loop and the bot's queue keeps moving. Only a storage failure leaves the
update unacknowledged.

### File uploads

An app uploads a file with a `multipart/form-data` body on the six methods that take one
(`sendPhoto`, `sendVideo`, `sendDocument`, `sendAudio`, `sendVoice`, `sendAnimation`): a file of up to
50 MiB, Telegram's upload limit for bots, plus 1 MiB for the rest of the form; every other request keeps the 1 MB limit. The hub reads the form
into an object shaped like a JSON body, so the upload goes through the same checks and the same
call path, and the Telegram client sends `multipart/form-data` whenever a parameter is a file.
Telegram receives a new form built from the checked fields, never the app's raw body, so a field
the app repeats cannot be checked in one version and sent in another. The upload is held in
memory: Node's built-in parser (`Request.formData()`) reads the whole body, and the hub takes no
dependency for a streaming one.

### Named groups

A group key (`client`) stands for a chat id. The Bot API can neither create a group nor add a
bot to one: a person does that in Telegram. So the hub learns which chats each bot is in from
the `my_chat_member` updates, and learns which chat a group key means from a token: `tg-hub
groups add-link` issues a `startgroup` link that carries it, and Telegram sends
`/start@bot <token>` in the group the person picked. Both happen before the access checks,
because a new group is in no access list yet. The token is what authorizes the link: 128 random
bits, single use, valid 24 hours, issued only through the admin API. A link gives no access to
the chat (the bot's access lists still apply), and a configured `chatId` wins over a link, so the
configuration stays the authority. A send to a group key is resolved to its chat id before the
outbound checks, so it passes exactly the checks a send to that chat id would.

In a group with topics, each bot gets a topic of its own, and the hub creates it rather than a
person, so that nobody has to create topics by hand and copy their ids from Telegram links. The
bot creates its own topic (`createForumTopic` with its token, which needs its `manage_topics`
right), the same way an app that manages topics would through the hub. The two moments when the
hub learns that a bot can have its topic are the ones it already handles: the add-link `/start`
and the bot's own `my_chat_member`. Both are processed in the ingest transaction, while Telegram
can only be called after the commit. So the transaction records a claim on the (group, bot, chat)
topic, and only the update that recorded the claim makes the call; the call's result then replaces
the claim with the topic's id or the reason it failed. Any other update, concurrent or after a
restart, finds the claim or the id and does nothing. A claim still present at startup means the
process stopped during the call; the hub cannot tell whether Telegram created the topic, so it
marks the claim as interrupted and never retries it by itself, which keeps the guarantee of at most
one topic; `tg-hub groups add-topic`, run by a person who has looked at the group, takes it over.
The same command creates the topic of a bot that was in the group before either moment. The ids
live in the database like linked chat ids, and a configured `threads` entry wins over them, so the
configuration stays the authority here too.

### Group administration with the user's account

Creating and deleting groups, and adding, removing or moving bots, need a user account, so
`tools/group-admin` ([group-admin.md](group-admin.md)) does them over MTProto with the person's
own account. It is kept out of the hub on purpose. Its session gives full access to that
person's Telegram account, so the session stays on their machine, in a file only they can read,
and the hub keeps working with bot tokens only. The package has its own lockfile and is not one
of the npm workspaces. As a result, the root `npm ci` used by the Docker image, the systemd
install and CI never installs the MTProto library, and `.dockerignore` leaves the folder out of
the image's build context. A separate CI job installs the tool and runs its own check.

The library is teleproto, pinned at 1.229.0 (published 2026-08-25). It is a maintained TypeScript
fork of GramJS, and that version depends on JavaScript packages only. The alternatives checked on
2026-10-09 were GramJS itself (`telegram`), last published on 2025-02-12, and `@mtcute/node`,
which depends on `better-sqlite3`, a native addon. Later teleproto versions add `cifrante`,
which uses native code when it can. The tool's logic sits behind a small interface with one
method per MTProto call, so its tests run against a fake client without the library.

### Signed events

HMAC-SHA256 over `"<timestamp>.<body>"` with one secret per app, header `v1=<hex>`; the version
prefix makes it possible to change the algorithm later. The receiver rejects a timestamp outside
the window (5 min): a captured request cannot be replayed beyond it. `event.id` (`<bot>:<update_id>`)
is stable from one delivery to the next and serves as the idempotency key.

### Rate limiter

Spacing per key: 1 s between two messages in the same chat, 3 s in a group (20/min),
1/30 s per bot. The slot in the chat is reserved first, the global slot only at the
moment of sending: a very active chat does not delay the others. A synchronous call waits at
most `maxWaitMs` (10 s), otherwise the hub answers 429 with `retry_after`. A Telegram `429`
penalizes the chat by `retry_after` seconds and the call is retried once if the wait fits
within the budget.

### A single instance

The state (deduplication, queue, prompts, polling offsets) is in **one SQLite file** held
by **one process**. This is deliberate:

- a bot has only one consumer of updates (a webhook or a `getUpdates`): running several
  instances of the hub would recreate exactly the problem it solves;
- the deduplication, the lock on terminal actions and the queue order rely on
  local transactions, with no distributed coordination;
- the load of a personal hub (a few bots, at most a few dozen messages per second because
  of Telegram's own limits) fits comfortably in one process.

What gets replicated is the apps: they only talk HTTP to the hub. Availability: a
restart of the hub loses nothing (Telegram keeps unacknowledged updates, the queue is
persistent). On Railway, a service with a volume cannot have replicas anyway
(https://docs.railway.com/reference/volumes).

### Security

See the [README](../README.md#security-model). Design points: constant-time comparisons
(hash, then `timingSafeEqual`, so no length leak); an app is authenticated
by comparing its hash against **all** the hashes; allow-list of Bot API methods with a
set of methods reserved to the hub that the config cannot reopen; the log masks
registered secrets and any bot token pattern, as well as the `text`/`caption` fields.

### Observability

JSON logs on stdout (one object per line). `/admin/metrics`: counters (updates received,
duplicates, refused, unrouted, events queued, deliveries, sends, rate-limit waits,
alerts), queue depth by state, last update and last error per bot, RSS.
`alerts` (optional): the hub itself sends to a chat the dead letters, the sends that
Telegram refuses for good (a 4xx, for example a broadcast to a user who blocked the bot), the
webhook errors reported by `getWebhookInfo` (checked every 5 min), a webhook that is no longer
the hub's URL at that check (deleted, for example by a local hub polling with the same token, or
set to another URL), which the hub then sets again, a bot whose setup (`getMe`, `setWebhook`,
`setMyCommands`) fails at startup (after its retries, for a network error), and polling
conflicts, at most once per type every 10 minutes.
Apps post their own alerts to the same chat with
`POST /v1/alerts`, so that no app needs the chat's id or its bot. The hub prefixes each one with
the app's name and queues it as its own job, at most once per app and key every 10 minutes. Each
app has its own keys, so no app can silence another app's alerts or the hub's. An alert that
Telegram refuses (`send failed` with app `_hub` in the log), or that is dead-lettered, raises no
other alert, since that alert would go to the same chat and fail the same way.
`/healthz` answers 503 once the hub's own Bot API
calls for a bot (`getUpdates`, or that `getWebhookInfo` check) have failed for 10 minutes or
more, and while a message to the alert chat was refused or dead-lettered in the last 24 hours with
no message delivered there since. An external monitor therefore also sees a revoked token, an
unreachable Bot API and an alert chat that no longer takes the hub's messages (a deleted topic, a
bot removed from the group), which no alert can report since the alert would go through the same
Bot API or to the same chat. The first message the alert chat takes again ends that 503, so a
repaired chat does not keep the hub unhealthy for a day.

## Verified Telegram facts

Verified on the official pages on 2026-10-07 (Bot API 10.3, published on 24 August 2026).

| fact | value | source |
|---|---|---|
| webhook secret header | `X-Telegram-Bot-Api-Secret-Token` | https://core.telegram.org/bots/api#setwebhook |
| `secret_token` | 1 to 256 characters, `A-Z`, `a-z`, `0-9`, `_`, `-` | https://core.telegram.org/bots/api#setwebhook |
| webhook ports | 443, 80, 88, 8443 | https://core.telegram.org/bots/api#setwebhook, https://core.telegram.org/bots/webhooks |
| webhook TLS | TLS 1.2 and later | https://core.telegram.org/bots/webhooks |
| webhook and polling are exclusive | `getUpdates` does not work while a webhook is set | https://core.telegram.org/bots/api#getupdates |
| `getUpdates` | `offset` (confirms the previous updates), `limit` 1-100, `timeout`, `allowed_updates` | https://core.telegram.org/bots/api#getupdates |
| `chat_member` | received only if explicitly requested in `allowed_updates` | https://core.telegram.org/bots/api#update |
| `callback_data` | 1 to 64 bytes | https://core.telegram.org/bots/api#inlinekeyboardbutton |
| `sendMessage` text | 1 to 4096 characters after entity parsing | https://core.telegram.org/bots/api#sendmessage |
| caption | 0 to 1024 characters | https://core.telegram.org/bots/api#sendphoto |
| `answerCallbackQuery` | required after a click, otherwise the button stays in the loading state; text 0-200 characters | https://core.telegram.org/bots/api#answercallbackquery |
| `BotCommand` | `command` 1-32 characters (lowercase, digits, `_`), `description` 1-256; 100 commands max | https://core.telegram.org/bots/api#botcommand, https://core.telegram.org/bots/api#setmycommands |
| deep link | payload up to 64 characters `A-Z a-z 0-9 _ -` | https://core.telegram.org/bots/features#deep-linking |
| ForceReply | `force_reply`, `input_field_placeholder` 1-64 characters, `selective` | https://core.telegram.org/bots/api#forcereply |
| files by URL and upload (checked again on 2026-10-12) | by URL: 5 MB for a photo, 20 MB for the rest; `multipart/form-data` upload: 10 MB for a photo, 50 MB for other files | https://core.telegram.org/bots/api#sending-files |
| download | `getFile` up to 20 MB; link `https://api.telegram.org/file/bot<token>/<file_path>` valid for at least 1 hour | https://core.telegram.org/bots/api#getfile |
| `sendMediaGroup` | 2 to 10 items | https://core.telegram.org/bots/api#sendmediagroup |
| errors | `ok`, `description`, `error_code`, `parameters.retry_after` (flood) | https://core.telegram.org/bots/api#making-requests, https://core.telegram.org/bots/api#responseparameters |
| method names | case-insensitive | https://core.telegram.org/bots/api#making-requests |
| rate limits | ~1 message/s per chat (short bursts tolerated), 20 messages/min per group, ~30 messages/s when broadcasting (more with paid broadcasts) | https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this |
| escaping | MarkdownV2: `_*[]()~\`>#+-=\|{}.!`; HTML: `<`, `>`, `&`, named entities `&lt; &gt; &amp; &quot;` | https://core.telegram.org/bots/api#formatting-options |
| member statuses | `creator`, `administrator`, `member`, `restricted`, `left`, `kicked` | https://core.telegram.org/bots/api#chatmember |
| groups (checked on 2026-10-09) | no Bot API method creates a group, supergroup or channel, or adds a user or a bot to a chat; a bot can leave a chat, and ban or unban members as an administrator | https://core.telegram.org/bots/api |
| `leaveChat` | the bot leaves a group, supergroup or channel given by `chat_id` | https://core.telegram.org/bots/api#leavechat |
| `my_chat_member` | the bot's own status changed in a chat; in private chats only when the user blocks or unblocks the bot | https://core.telegram.org/bots/api#update |
| administrator rights | the `can_*` fields and `is_anonymous` of `ChatMemberAdministrator`; `can_be_edited` says whether the bot may edit that member | https://core.telegram.org/bots/api#chatmemberadministrator |
| group bot link | `t.me/<bot>?startgroup=<parameter>&admin=<rights>`: parameter up to 64 base64url characters, rights joined with `+` (`change_info`, `post_messages`, `edit_messages`, `delete_messages`, `restrict_members`, `invite_users`, `pin_messages`, `manage_topics`, `promote_members`, `manage_video_chats`, `anonymous`, `manage_chat`, `post_stories`, `edit_stories`, `delete_stories`, `manage_direct_messages`, `manage_tags`); with `admin`, rights the bot already holds are kept and the new ones added | https://core.telegram.org/api/links#bot-links |
| group `/start` | after a `startgroup` link, the group's update contains `/start@<bot> <parameter>` | https://core.telegram.org/bots/features#deep-linking |
| `createForumTopic` (checked on 2026-10-12, Bot API 10.3) | creates a topic in a forum supergroup or in a private chat with a user; `chat_id`, `name` of 1 to 128 characters, optional `icon_color` and `icon_custom_emoji_id`; in a supergroup the bot must be an administrator with the `can_manage_topics` right; returns a `ForumTopic` (`message_thread_id`, `name`, `icon_color`…) | https://core.telegram.org/bots/api#createforumtopic, https://core.telegram.org/bots/api#forumtopic |
| `can_manage_topics` (checked on 2026-10-12) | the administrator may create, rename, close and reopen forum topics; supergroups only | https://core.telegram.org/bots/api#chatmemberadministrator |
| `is_forum` (checked on 2026-10-12) | field of `Chat`: true when the supergroup is a forum (has topics enabled) | https://core.telegram.org/bots/api#chat |
| Bot API chat ids (checked on 2026-10-09) | a basic group is `-(its id)`, from `-999999999999` to `-1`; a supergroup or channel is `-(1000000000000 + its id)`, from `-1997852516352` to `-1000000000001` | https://core.telegram.org/api/bots/ids |
| `channels.createChannel` | `megagroup` creates a supergroup, `forum` makes it a forum with topics; users only | https://core.telegram.org/method/channels.createChannel |
| `channels.deleteChannel` | deletes a channel or supergroup; `CHAT_ADMIN_REQUIRED` without the rights, `CHANNEL_TOO_LARGE` above about 1000 members; users only | https://core.telegram.org/method/channels.deleteChannel |
| `channels.inviteToChannel` | adds users to a channel or supergroup; `USER_BOT`: a bot can only be an administrator in a channel; users only | https://core.telegram.org/method/channels.inviteToChannel |
| `channels.editAdmin` | sets the `chatAdminRights` of a user in a supergroup or channel | https://core.telegram.org/method/channels.editAdmin, https://core.telegram.org/constructor/chatAdminRights |
| `channels.editBanned` | bans, unbans or kicks a user; `chatBannedRights.view_messages` set means the user cannot see the group | https://core.telegram.org/method/channels.editBanned, https://core.telegram.org/constructor/chatBannedRights |
| bot link rights and `chatAdminRights` | `restrict_members` is `ban_users`, `promote_members` is `add_admins`, `manage_video_chats` is `manage_call`, `manage_chat` is `other`, `manage_tags` is `manage_ranks`; the other names are the same | https://core.telegram.org/api/links#bot-links |

### Unverified

- **Removing the keyboard with `reply_markup: { "inline_keyboard": [] }`** in `editMessageText` /
  `editMessageReplyMarkup`: common practice, but the documentation only says that the
  parameter is optional. If Telegram changed its behavior, the buttons would stay
  displayed (with no security consequence: the prompt is closed on the hub side).
- **Unit of the 4096 "characters" limit**: the splitting counts UTF-16 units (the JavaScript
  length), which never exceeds 4096 code points; the documentation does not
  specify the unit.
- **Per-group limit**: applied as a 3 s spacing, which can let 21
  messages through in a sliding window of exactly 60 s.
- **The MTProto calls of `tg-group-admin`** have not been made against Telegram: the logic is
  tested against a fake client and the calls are type-checked against teleproto. The steps and
  the commands that check them are in [group-admin.md](group-admin.md#not-verified-against-telegram).
  Two points in particular: whether removing a bot that is an administrator needs the demotion the
  tool does first, and whether a user account resolves an existing group's id once its dialogs are
  loaded.

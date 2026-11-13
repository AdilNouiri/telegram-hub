# Managing groups with your Telegram account

The Bot API cannot create a group, delete one, or add a bot to one (see
[architecture.md](architecture.md#verified-telegram-facts)). `tg-group-admin` does these steps
with **your own Telegram account**, through MTProto, the protocol the Telegram apps use. It can:

- create a supergroup, with topics or without, and add bots to it;
- delete a group you created;
- add a bot to a group, as a member or as an administrator with chosen rights;
- remove a bot from a group;
- move a bot from one group to another.

After a create or an add, it prints the chat id and the lines to add to the hub configuration.

The tool runs on your machine only. It lives in `tools/group-admin`, a separate npm package
with its own lockfile, outside the repository's workspaces. The repository's `npm ci`, the
Docker image (`.dockerignore` leaves `tools` out of the build) and the systemd install
therefore never install it or its MTProto library.

## Install

Node.js 24 or later, from the repository:

```bash
npm ci --prefix tools/group-admin
```

This installs [teleproto](https://www.npmjs.com/package/teleproto) 1.229.0, a TypeScript MTProto
client derived from GramJS, with JavaScript-only dependencies.

Run the tool with either of these two forms; below, `tg-group-admin <command>` means either:

```bash
npm run --prefix tools/group-admin tg-group-admin -- <command>
node tools/group-admin/src/main.ts <command>     # Node 26 runs the TypeScript source directly
```

## Credentials and login

The tool needs an API id and an API hash, which identify an application to Telegram. Create
them at https://my.telegram.org, under "API development tools". Put them in your shell's
environment and nowhere in the repository:

```bash
export TELEGRAM_API_ID=<api id>
export TELEGRAM_API_HASH=<api hash>
```

Log in once:

```bash
tg-group-admin login
```

The tool asks for your phone number, the login code Telegram sends you, and your two-step
verification password if you have one (the password is not echoed). It then stores the
session in a file:

- `$XDG_CONFIG_HOME/telegram-hub/group-admin.session` when `XDG_CONFIG_HOME` is set;
- otherwise `~/.config/telegram-hub/group-admin.session` on Linux;
- otherwise `~/Library/Application Support/telegram-hub/group-admin.session` on macOS.

The file has mode 600, in a directory with mode 700 when the tool creates it. **The session
gives full access to your Telegram account.** The tool never prints it, never logs it and never
sends it anywhere; the hub never sees it. Do not copy it to another machine or into a
deployment variable. `tg-group-admin logout` ends the session on Telegram's side and deletes the
file. The session is also listed in Telegram under Settings, Devices, where you can end it too.

## Commands

| command | what it does |
|---|---|
| `login` | log in once and store the session |
| `logout` | end the session on Telegram and delete the file |
| `create <key> <title> [--topics] [--bot @username]... [--admin rights]` | create a supergroup (a forum with topics when `--topics` is given), then add each bot |
| `delete <chat id> [--yes]` | delete a group you created, for every member; asks you to type its title unless `--yes` is given |
| `add-bot <chat id> @username [--admin rights] [--key group]` | add a bot as a member, or as an administrator with `--admin` |
| `remove-bot <chat id> @username` | remove a bot from a group |
| `move-bot @username <from chat id> <to chat id> [--admin rights] [--key group]` | add the bot to the second group, then remove it from the first |

- **Chat ids** are the ids the hub uses (`chatId` in the configuration, `tg-hub groups`).
  For a supergroup, that id is `-(1000000000000 + its MTProto id)`, so it starts with `-100`.
  Basic groups are not supported. Telegram turns a basic group into a supergroup when, for
  example, topics are enabled, and the group then gets a new id.
- **Bots** are given by their Telegram username. The tool checks that each one is a bot before
  it changes anything. It never adds or removes people.
- **Rights** are joined with `+` and use the same names as `tg-hub groups add-link`. Each name
  sets one MTProto `chatAdminRights` flag:
  `change_info`, `post_messages`, `edit_messages`, `delete_messages`, `invite_users`,
  `pin_messages`, `manage_topics`, `anonymous`, `post_stories`, `edit_stories`,
  `delete_stories` and `manage_direct_messages` set the flag of the same name;
  `restrict_members` sets `ban_users`, `promote_members` sets `add_admins`,
  `manage_video_chats` sets `manage_call`, `manage_chat` sets `other`, and `manage_tags` sets
  `manage_ranks` (https://core.telegram.org/api/links#bot-links).
- **`--key`** only names the group in the printed configuration. Without it, the printed line
  uses `"<group key>"`, which you replace.
- **Adding** a bot that is already in the group only changes its rights. A bot that was banned
  is unbanned first.
- **Removing** a bot takes away its administrator rights first, if it has any. The tool then
  bans the bot and unbans it right away, so that it leaves the group without staying on the
  group's banned list, and can be added again later.
- **Moving** checks that the bot is in the first group, then adds it to the second group before
  it removes it from the first. If the add fails, nothing is removed. If only the removal fails,
  the tool says that the bot is now in both groups, prints the `remove-bot` command to retry,
  and exits with status 1. `--admin` sets the bot's rights in the second group; rights are not
  copied from the first.
- **Deleting** works only for a group you created.

## Typical use

The client and venture groups, with placeholder bot usernames:

```bash
tg-group-admin create client "Client" --bot @client_notify_bot --admin delete_messages+pin_messages
tg-group-admin create venture "Venture" --topics --bot @venture_ops_bot --bot @venture_alerts_bot --admin delete_messages+pin_messages+manage_topics
```

Each command prints something like:

```
Created the supergroup "Client": chat id -1001234567890.
Added @client_notify_bot as an administrator (delete_messages, pin_messages).

Hub configuration, in "groups" (list the hub names of the bots expected there in "bots"):
  "client": { "chatId": -1001234567890, "title": "Client" }
A bot that has "access.chats" in the hub configuration also needs -1001234567890 in that list.
```

To adopt a group that already exists, either use `tg-hub groups add-link` (Bot API, no login
needed, see [configuration.md](configuration.md#adding-a-bot-to-a-group-and-learning-its-chat-id)),
or add a bot to it with this tool when you know its chat id. `tg-hub groups` lists the chats each
bot is already in:

```bash
tg-group-admin add-bot -1001234567890 @client_notify_bot --key client
```

Add, remove and move a bot:

```bash
tg-group-admin add-bot -1009876543210 @venture_alerts_bot --admin delete_messages --key venture
tg-group-admin remove-bot -1009876543210 @venture_alerts_bot
tg-group-admin move-bot @venture_alerts_bot -1009876543210 -1001234567890 --key client
```

Then copy the printed lines into the hub configuration: `hub.config.json`, or the
`HUB_CONFIG_JSON` variable of a deployed hub, followed by a restart. The hub records each bot's
own membership changes by itself (`tg-hub groups`), so it sees the new groups even before
the configuration names them. Sending to a group by its key, and routing by it, need the
`groups` entry.

The hub creates each bot's topic in a group with topics only once the group is declared
([Topics the hub creates](configuration.md#topics-the-hub-creates)). A bot that `create --bot`
added before that gets no topic by itself: once the `groups` entry is in place, run
`tg-hub groups add-topic <bot> <group>` for it. To skip that step, create the group without
`--bot` and add each bot with `tg-hub groups add-link ... --admin manage_topics`
([Create a new category](configuration.md#create-a-new-category)).

## Not verified against Telegram

The command logic is tested against a fake MTProto client (`tools/group-admin/test`). The calls
to teleproto are type-checked against the types of version 1.229.0
(`npm run --prefix tools/group-admin check`). No call was made to Telegram while writing the
tool, so every real call below is **UNVERIFIED** until you run it. Try them on a scratch group
first, in this order:

| step | MTProto calls | command to run, and what to check |
|---|---|---|
| login | teleproto `client.start` (phone, code, password) | `tg-group-admin login`; then `ls -l <session file>` shows `-rw-------` and the session appears in Telegram under Settings, Devices |
| create | `channels.createChannel` with `megagroup` and `forum` | `tg-group-admin create scratch "Scratch test" --topics`; the group appears in Telegram with topics, and the printed chat id starts with `-100` |
| add as administrator | `contacts.resolveUsername`, `channels.getParticipant`, `channels.inviteToChannel`, `channels.editAdmin` | `tg-group-admin add-bot <scratch chat id> @<bot username> --admin delete_messages+pin_messages`; the bot is an administrator with those two rights in Telegram, and `tg-hub groups` lists the bot in a chat with the same chat id that the tool printed |
| find an existing group | `getDialogs`, then the cached entity | the same `add-bot` on a group created in Telegram's app |
| remove | `channels.editAdmin` with no rights, then `channels.editBanned` twice | `tg-group-admin remove-bot <scratch chat id> @<bot username>`; the bot is gone from the group and not in its banned list, and `add-bot` works again |
| move | the add calls, then the remove calls | `tg-group-admin move-bot @<bot username> <scratch chat id> <second scratch chat id>` |
| delete | `channels.getChannels`, `channels.deleteChannel` | `tg-group-admin delete <scratch chat id>`; the group disappears for every member |
| logout | `auth.logOut` | `tg-group-admin logout`; the session leaves Settings, Devices, and the file is gone |

Each command should also return to the prompt by itself. The tool closes the connection with
teleproto's `destroy()`, and a command that keeps running after its last line would mean the
library leaves something open.

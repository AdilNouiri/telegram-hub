# Deployment

The hub is **one** Node.js 24 process with **one** SQLite file. It needs:

- a public **HTTPS** URL for the webhooks, on a port accepted by Telegram: 443, 80, 88
  or 8443, with TLS 1.2 or later (https://core.telegram.org/bots/webhooks). In practice, a reverse
  proxy (Caddy, Traefik, the platform) terminates TLS on 443 and forwards to the hub on 8080;
- a persistent disk for `HUB_DB_PATH`;
- the environment variables listed in [configuration.md](configuration.md#environment-variables).

Without a public URL (a development machine, a machine behind a NAT), the hub works in long polling:
do not set `publicUrl`, or force `HUB_TRANSPORT=polling`.

The hub calls `setWebhook` (with `secret_token` and `allowed_updates`) and `setMyCommands` at
every startup: changing the URL, the secret or the commands only requires a restart. A bot whose
setup fails at startup raises an alert; after a network error (Telegram unreachable, a timeout)
the hub first tries the setup again after 5 s, 15 s, 1 min and 5 min, and alerts when the last
try fails too or a try fails with a Bot API error. Every 5 minutes, the hub also checks with
`getWebhookInfo` that Telegram still sends each webhook bot's updates to the hub's URL; when the
webhook is missing or points elsewhere, the hub sets it again and raises an alert.

## Preparing the secrets

```bash
npm run tg-hub -- new-secret            # HUB_ADMIN_KEY
npm run tg-hub -- new-secret            # HUB_WEBHOOK_SECRET
npm run tg-hub -- new-secret            # one signing secret per app that receives events
npm run tg-hub -- new-key               # one key per app: the key goes to the app, the keySha256 in the config
npm run tg-hub -- check-config hub.config.json
```

(`npm run tg-hub -- <command>` from the repository after `npm run build`; equivalent:
`node packages/cli/dist/main.js <command>`. In the rest of this document, `tg-hub <command>` means
either of these two forms.)

## VPS (for example Hetzner) with Docker

```bash
docker build -t telegram-hub .
docker volume create telegram-hub-data
docker run -d --name telegram-hub --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v telegram-hub-data:/data \
  -v /etc/telegram-hub/hub.config.json:/config/hub.config.json:ro \
  --env-file /etc/telegram-hub/hub.env \
  telegram-hub
```

`/etc/telegram-hub/hub.env` (permissions `600`) contains the tokens and secrets. The image (about
84 MB on top of `node:24-slim`, nearly all of it `@sentry/node` and its dependencies, see
[memory and footprint](#memory-and-footprint)) runs as the `node` user, writes to `/data` and exposes
a `HEALTHCHECK` on `/healthz`, which fails when the database fails, when a bot's Bot API
calls have failed for 10 minutes, or when a message to the alert chat was refused or
dead-lettered in the last 24 hours and none has been delivered there since
([api.md](api.md#administration)).

Caddy reverse proxy (automatic Let's Encrypt certificate), `/etc/caddy/Caddyfile`:

```
hub.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

`publicUrl` is then `https://hub.example.com`. Do not expose port 8080 directly.

## VPS without Docker: systemd

Useful when a bot already runs as a systemd service on the same machine.

```bash
sudo useradd --system --home /opt/telegram-hub --shell /usr/sbin/nologin telegram-hub
sudo git clone <this repository> /opt/telegram-hub
cd /opt/telegram-hub && sudo npm ci && sudo npm run build && sudo npm prune --omit=dev
sudo install -d -m 750 -o root -g telegram-hub /etc/telegram-hub
# /etc/telegram-hub/hub.config.json and /etc/telegram-hub/hub.env (mode 640, group telegram-hub)
```

`/etc/systemd/system/telegram-hub.service`:

```ini
[Unit]
Description=Telegram Hub gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=telegram-hub
Group=telegram-hub
WorkingDirectory=/opt/telegram-hub
EnvironmentFile=/etc/telegram-hub/hub.env
Environment=HUB_CONFIG=/etc/telegram-hub/hub.config.json
Environment=HUB_DB_PATH=/var/lib/telegram-hub/hub.sqlite
Environment=HUB_HOST=127.0.0.1
Environment=HUB_PORT=8080
StateDirectory=telegram-hub
ExecStart=/usr/bin/node /opt/telegram-hub/packages/gateway/dist/main.js
Restart=always
RestartSec=2
TimeoutStopSec=20
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-hub
journalctl -u telegram-hub -f        # JSON logs
```

The hub stops cleanly on `SIGTERM` (it finishes the deliveries in progress and closes the database).
Adjust the path of `node` (`command -v node`).

## Railway

References: https://docs.railway.com/volumes and https://docs.railway.com/reference/volumes.

1. Create a service from this repository; Railway builds the `Dockerfile` found at the root
   (https://docs.railway.com/builds/dockerfiles).
2. **Attach a volume** mounted on `/data` (the volume is mounted when the container starts,
   not during the build). Keep `HUB_DB_PATH=/data/hub.sqlite` (already the image default).
3. The image runs as a non-root user; Railway states that such images have permission
   problems on a volume and suggests `RAILWAY_RUN_UID=0`: add this variable.
4. Variables: the whole configuration in `HUB_CONFIG_JSON` (it contains no secret),
   the tokens, `HUB_ADMIN_KEY`, `HUB_WEBHOOK_SECRET`, the signing secrets. The image sets
   `HUB_PORT=8080`, so the hub listens on 8080 and does not use the `PORT` that Railway injects.
5. Generate a public domain pointing to port 8080 and put it in `publicUrl`.

Railway constraints to be aware of: **no replicas with a volume** (consistent with the choice
of a single instance) and **a short outage at every redeploy** of a service with a volume.
During that outage, Telegram keeps the updates and resends them; nothing is lost. Volume sizes
depend on the plan (0.5 GB on trial, 5 GB Hobby, 50 GB Pro): the hub only uses
a few MB, since the history is purged after `retentionDays`.

Apps on Railway talk to the hub through its public domain (or Railway's private network if the
hub is in the same project); they can have as many replicas as needed.

## Delivering to a tailnet address

An app that only listens on a Tailscale tailnet (through Tailscale Serve, for example
`https://mac.example-tailnet.ts.net:8443/...`) can still receive events: set `TS_AUTHKEY` and the
image joins the tailnet before it starts the hub. Without `TS_AUTHKEY` nothing changes.

How it works (`hub-start.sh`): `tailscaled` runs in userspace mode (no TUN device and no
extra privilege, so it works on Railway), as an ephemeral node with its state in memory, and
opens an HTTP proxy on `127.0.0.1:1055`. The hub's `fetch` goes through that proxy
(`NODE_USE_ENV_PROXY`, Node 24 or later), except for the hosts in `NO_PROXY`: by default the
Bot API, Railway's private and public domains and Sentry, which keep a direct path. TLS stays
end to end: the proxy only tunnels the connection to the app's Serve certificate.
References: https://tailscale.com/kb/1112/userspace-networking and
https://nodejs.org/api/cli.html#node_use_env_proxy1.

1. In the tailnet policy, declare a tag for the hub and allow it to reach only the app's Serve
   port, for example:

   ```json
   "tagOwners": { "tag:telegram-hub": ["autogroup:admin"] },
   "grants": [{ "src": ["tag:telegram-hub"], "dst": ["mac"], "ip": ["tcp:8443"] }]
   ```

   with `mac` a host alias of the app's device. If the policy still has an allow-all rule,
   narrow it so that its `src` no longer covers `tag:telegram-hub`.
2. Create an OAuth client (Settings, OAuth clients) with the `auth_keys` write scope and the
   tag `tag:telegram-hub`. Its secret does not expire, unlike an auth key (90 days at most),
   so no rotation date can silently cut the hub off; in exchange, a leaked secret stays valid
   until the client is revoked: rotate it as an app's signing secret is
   ([Rotations](#rotations)), and its scope limits it to adding tagged nodes.
3. Railway variable: `TS_AUTHKEY=<client secret>?ephemeral=true&preauthorized=true`. The node
   is named `telegram-hub` and tagged `tag:telegram-hub`. `NO_PROXY` replaces the default list
   of direct hosts.
4. Set the app's `deliveryUrl` to its tailnet address and redeploy. The hub's log shows
   `tailscale up failed` if the tailnet refused the key; deliveries to that app then fail and
   are retried, while the hosts in `NO_PROXY` keep their direct path. A host outside that
   list goes through tailscaled, so it fails too if tailscaled stops: add an app's host to
   `NO_PROXY` when it is neither on the tailnet nor on Railway.

Each deploy joins as a new ephemeral node; the previous one is removed by Tailscale once
offline. tailscaled's own log lines (plain text) appear in the service's logs at start; it
sends no logs to Tailscale (`--no-logs-no-support`). The start script hands the key to
`tailscale up` through a file it removes at once, so neither tailscaled nor the hub keeps it
in its environment.

## The SDK package

The SDK is the private npm package `@adilnouiri/telegram-hub-sdk`, published on GitHub Packages
(https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry).
Every app installs the same package; there is nothing to publish per app.

### Installing it in an app

GitHub Packages only accepts a personal access token (classic) to install a package, with at
least the `read:packages` scope. Create one with only that scope for the builds of the apps.
Give it an expiration date, and add that date to `jobs/expiry-watch/config.json` of the
`cron-jobs` repository: once the token expires, every `npm ci` of the apps fails, and the
expiry-watch job announces the renewal before that day.

1. Add an `.npmrc` next to the app's `package.json`. It holds no secret and is committed:

   ```
   @adilnouiri:registry=https://npm.pkg.github.com
   //npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
   ```

   npm replaces `${NODE_AUTH_TOKEN}` with the environment variable of that name.
2. With the token in `NODE_AUTH_TOKEN`, run `npm install @adilnouiri/telegram-hub-sdk`.
3. Give the token, in `NODE_AUTH_TOKEN`, to every place that runs `npm ci` for the app:
   - **Railway**: a service variable. A Dockerfile build sees it only if the stage that runs
     `npm ci` declares `ARG NODE_AUTH_TOKEN` (https://docs.railway.com/builds/dockerfiles).
     Declare it in a build stage, not in the final stage, so that the image does not carry it.
   - **GitHub Actions of another repository**: a repository secret holding the token. Or, in the
     package settings under "Manage Actions access", add that repository with the Read role and
     use `secrets.GITHUB_TOKEN`
     (https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).

### Publishing a new version

1. Raise `version` in `packages/sdk/package.json`, and the exact version that the gateway, the CLI
   and `examples/basic-app` depend on; merge.
2. Push a tag `sdk-v<version>` on the merge commit.
3. Publish from the Mac, in a clean detached worktree at the tag. No workflow publishes the
   SDK: GitHub Actions jobs do not start on this account.

   ```sh
   git worktree add --detach <path> sdk-v<version>
   cd <path> && vault run --project claude -- npm run publish:sdk
   git worktree remove <path>
   ```

   `scripts/publish-sdk.sh` refuses, before changing anything (exit 2), an unset
   `TELEGRAM_HUB_GITHUB_PACKAGES_PUBLISH_TOKEN` (a classic personal access token with the
   `write:packages` scope), a tree that is not clean, and a tag `sdk-v<version>` that is
   missing, not at `HEAD` or not on `origin` at that commit. `vault run` exports
   every secret of the project, so the script first drops all but a few plain variables:
   `npm ci` and `npm run check` inherit no secret, and `npm publish` gets only this token,
   through a temporary npm config file that names the token variable, never its value. The
   SDK is rebuilt from scratch, so that no stale file of `packages/sdk/dist` is packed.

## Backup

The useful state is in the SQLite file (WAL mode). Consistent hot copy:

```bash
sqlite3 /var/lib/telegram-hub/hub.sqlite ".backup '/var/backups/telegram-hub.sqlite'"
```

On Railway, use volume backups. Losing the database is not serious: you lose the
dead letters, the open prompts and the deduplication history, not the configuration. It also
holds the chats that `tg-hub groups add-link` linked and the forum topics the hub created
([configuration.md](configuration.md#topics-the-hub-creates)). They survive restarts and
redeploys with the volume. `tg-hub groups` shows them (`chatIdSource: "link"`,
`threadSource: "stored"`) and prints the `threads` settings to paste: copy them into the
configuration so that losing the database does not lose them.

## Rotations

### A bot's token (leak or a person leaving)

1. In @BotFather: `/revoke`, choose the bot; the old token stops working
   immediately.
2. Put the new token in the bot's `tokenEnv` variable (and nowhere else: no
   app knows it).
3. Restart the hub: it registers the webhook again with the new token. Check with
   `tg-hub bots`. Updates that arrived in the meantime stay with Telegram.

### Webhook secret

Change `HUB_WEBHOOK_SECRET` then restart: the hub calls `setWebhook` again with the new derived
secrets. The few updates sent with the old secret during the restart are
refused (401) and then resent by Telegram with the new one.

### An app's key (without downtime)

1. `tg-hub new-key`; add the new hash next to the old one:
   `"keySha256": ["<old>", "<new>"]`, restart the hub.
2. Deploy the app with the new key.
3. Remove the old hash, restart the hub.

In case of a leak, skip step 1: replace the hash directly, and the old key is refused
as soon as the hub restarts.

### An app's signing secret (without downtime)

1. Deploy the app with `signingSecret: [new, old]` (the SDK accepts a list).
2. Put the new secret in the hub's `signingSecretEnv` variable, restart the hub.
3. Remove the old secret from the app.

### Admin key

Change `HUB_ADMIN_KEY` and restart.

## Memory and footprint

Measured figures: see the [README](../README.md#limits). The one runtime dependency installed in
production is `@sentry/node`, with the packages it depends on: the image's `node_modules` holds
about 83 MB (measured with `du` after `npm ci --omit=dev` on 2026-10-15), next to links to the
repository's packages. The hub loads it only when `SENTRY_DSN` is set; without it, the process
loads none of these packages. About 29 MB of them are never loaded even with `SENTRY_DSN`:
`@sentry/node` 11 depends on `@sentry/bundler-plugins`, which brings Sentry's `sentry` CLI,
`oxc-parser` and `glob`, for its bundler entry points (`@sentry/node/vite`, `/webpack`, `/rollup`,
`/esbuild`), which the hub does not use. With `SENTRY_DSN` set, loading and starting the SDK adds
about 55 MB of RSS and 14 MB of JavaScript heap (measured on 2026-10-15, Node 24.21, the SDK on
its own). `tools/group-admin` ([group-admin.md](group-admin.md)) has its own
lockfile and is not an npm workspace, so neither the image nor `npm ci` at the root installs
it; `.dockerignore` also leaves it out of the image's build context. On a small machine, `NODE_OPTIONS=--max-old-space-size=64` bounds the
JavaScript heap (a 3-minute idle test with 16 MB ran without errors, without `SENTRY_DSN`).

File uploads ([api.md](api.md#uploading-files)) need more room, outside the JavaScript heap: the hub
holds several copies of an upload while it handles it. Measured on 2026-10-12 (Node 24.21, Linux
x86-64, a fake local Bot API in another process), one 50 MB upload raised the hub's peak RSS from
about 105 MB to about 430 MB with `--max-old-space-size=64`, and to about 490 MB without it. Count
that much for each large upload that can arrive at the same time when sizing the machine.

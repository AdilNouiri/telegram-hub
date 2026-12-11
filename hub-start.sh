#!/bin/sh
# Starts the hub; with TS_AUTHKEY set, first joins a Tailscale tailnet in userspace mode so that
# an app's deliveryUrl can be a tailnet address (docs/deployment.md, "Delivering to a tailnet").
set -eu

if [ -n "${TS_AUTHKEY:-}" ]; then
  dir="${TMPDIR:-/tmp}/tailscale"
  mkdir -p "$dir"
  # The key goes to `tailscale up` through a file removed right after, never through an
  # environment or a command line that tailscaled or the hub would keep.
  (umask 077 && printf '%s' "$TS_AUTHKEY" > "$dir/authkey")
  unset TS_AUTHKEY
  tailscaled --tun=userspace-networking --state=mem: --statedir="$dir" --no-logs-no-support \
    --socket="$dir/tailscaled.sock" --outbound-http-proxy-listen=127.0.0.1:1055 &
  if ! tailscale --socket="$dir/tailscaled.sock" up --auth-key="file:$dir/authkey" \
    --hostname=telegram-hub --advertise-tags=tag:telegram-hub --timeout=60s; then
    echo '{"level":"error","msg":"tailscale up failed: deliveries to tailnet addresses will fail"}' >&2
  fi
  rm -f "$dir/authkey"
  # Only what NO_PROXY leaves out goes through tailscaled: Telegram, Railway's networks and
  # Sentry keep a direct path, so a tailscaled failure cannot stop them.
  export NODE_USE_ENV_PROXY=1 HTTP_PROXY="http://127.0.0.1:1055" HTTPS_PROXY="http://127.0.0.1:1055"
  export NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,api.telegram.org,.railway.internal,.up.railway.app,.sentry.io}"
fi

exec node packages/gateway/dist/main.js

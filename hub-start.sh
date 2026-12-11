#!/bin/sh
# Starts the hub; with TS_AUTHKEY set, first joins a Tailscale tailnet in userspace mode so that
# an app's deliveryUrl can be a tailnet address (docs/deployment.md, "Delivering to a tailnet").
set -eu

if [ -n "${TS_AUTHKEY:-}" ]; then
  dir="${TMPDIR:-/tmp}/tailscale"
  mkdir -p "$dir"
  proxy="127.0.0.1:${TS_PROXY_PORT:-1055}"
  tailscaled --tun=userspace-networking --state=mem: --statedir="$dir" \
    --socket="$dir/tailscaled.sock" --outbound-http-proxy-listen="$proxy" &
  if ! tailscale --socket="$dir/tailscaled.sock" up --auth-key="$TS_AUTHKEY" \
    --hostname="${TS_HOSTNAME:-telegram-hub}" --advertise-tags="${TS_TAGS:-tag:telegram-hub}" \
    --timeout=60s; then
    echo '{"level":"error","msg":"tailscale up failed: deliveries to tailnet addresses will fail"}' >&2
  fi
  unset TS_AUTHKEY
  # Only what NO_PROXY leaves out goes through tailscaled: Telegram, Railway's networks and
  # Sentry keep a direct path, so a tailscaled failure cannot stop them.
  export NODE_USE_ENV_PROXY=1 HTTP_PROXY="http://$proxy" HTTPS_PROXY="http://$proxy"
  export NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,api.telegram.org,.railway.internal,.up.railway.app,.sentry.io}"
fi

exec node packages/gateway/dist/main.js

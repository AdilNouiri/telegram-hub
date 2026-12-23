#!/usr/bin/env bash
# Publishes packages/sdk to GitHub Packages from the Mac. Run from a clean checkout at the tag:
#   vault run --project claude -- npm run publish:sdk
# GitHub Actions jobs do not start on this account, so no workflow publishes the SDK.
set -euo pipefail

token_setting=TELEGRAM_HUB_GITHUB_PACKAGES_PUBLISH_TOKEN

# vault run exports every secret of the project, other packages' publish tokens included:
# no command below may inherit one.
for name in $(compgen -e); do
  case "$name" in
    HOME | PATH | TMPDIR | USER | LOGNAME | SHELL | LANG | TERM | SSH_AUTH_SOCK) ;;
    "$token_setting") export -n "$name" ;;
    *) unset "$name" ;;
  esac
done

cd "$(git rev-parse --show-toplevel)"

fail() {
  echo "publish-sdk: $1" >&2
  exit 2
}

[ -n "${!token_setting:-}" ] || fail "$token_setting is not set: run under vault run --project claude"
[ -z "$(git status --porcelain)" ] || fail "the working tree is not clean"

version="$(node --print 'require("./packages/sdk/package.json").version')"
tag="sdk-v$version"
head="$(git rev-parse HEAD)"

local_commit="$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}")" || fail "tag $tag is missing"
[ "$local_commit" = "$head" ] || fail "tag $tag is not at HEAD"
remote_refs="$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}")" || fail "git ls-remote origin failed"
remote_commit="$(awk '{c = $1} /\^\{\}$/ {p = $1} END {print (p != "" ? p : c)}' <<<"$remote_refs")"
[ "$remote_commit" = "$head" ] || fail "tag $tag is not on origin at HEAD"

# Both are ignored by Git: a stale file in dist would be packed, and tsc would not rebuild a
# deleted dist whose build info remains.
rm -rf packages/sdk/dist packages/sdk/tsconfig.build.tsbuildinfo
npm ci
npm run check

config_dir="$(mktemp -d)"
trap 'rm -rf "$config_dir"' EXIT
printf '@adilnouiri:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=${%s}\n' "$token_setting" \
  >"$config_dir/publish.npmrc"

export "$token_setting"
npm publish --workspace packages/sdk --userconfig "$config_dir/publish.npmrc"
echo "publish-sdk: published @adilnouiri/telegram-hub-sdk@$version"

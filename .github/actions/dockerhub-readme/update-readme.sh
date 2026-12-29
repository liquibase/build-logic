#!/usr/bin/env bash
# Inputs come from action.yml as DH_* variables. Secrets reach curl on stdin, never in its arguments.
set -euo pipefail

api="${DH_API:-https://hub.docker.com/v2}"
max_readme_bytes=25000
max_short_chars=100

fail() { echo "::error::$1"; exit 1; }

for name in DH_USERNAME DH_PASSWORD DH_REPOSITORY; do
  [ -n "${!name:-}" ] || fail "dockerhub-readme: $name is empty"
done
[[ "$DH_REPOSITORY" =~ ^[a-z0-9_-]+/[a-z0-9._-]+$ ]] || fail "Not a namespace/name repository: $DH_REPOSITORY"
[ -s "$DH_README" ] || fail "README is missing or empty: $DH_README"
[ "$(wc -c < "$DH_README")" -le "$max_readme_bytes" ] || fail "$DH_README is over Docker Hub's $max_readme_bytes byte limit"
[ "$(jq -n 'env.DH_SHORT_DESCRIPTION // "" | length')" -le "$max_short_chars" ] || fail "The short description is over $max_short_chars characters"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Prints the HTTP status and leaves the reply in $tmp/reply.json. Extra arguments go to curl.
request() {
  curl -sS --max-time 30 --retry 3 -o "$tmp/reply.json" -w '%{http_code}' -H 'Content-Type: application/json' "$@" || true
}
reason() { jq -r '.message // .detail // "no reason given"' "$tmp/reply.json" 2>/dev/null || echo "no reason given"; }

status="$(jq -n '{identifier: env.DH_USERNAME, secret: env.DH_PASSWORD}' | request --data-binary @- "$api/auth/token")"
[ "$status" = 200 ] || fail "Docker Hub login as $DH_USERNAME failed: HTTP $status, $(reason)"
bearer="$(jq -r '.access_token // empty' "$tmp/reply.json")"
[ -n "$bearer" ] || fail "Docker Hub login returned no token"
echo "::add-mask::$bearer"
authed() { printf 'header = "Authorization: Bearer %s"\n' "$bearer" | request -K - "$@"; }

jq -n --rawfile readme "$DH_README" \
  '{full_description: $readme} + (env.DH_SHORT_DESCRIPTION // "" | if . == "" then {} else {description: .} end)' > "$tmp/body.json"

url="$api/namespaces/${DH_REPOSITORY%%/*}/repositories/${DH_REPOSITORY#*/}"
status="$(authed -X PATCH --data-binary @"$tmp/body.json" "$url")"
[[ "$status" = 2* ]] || fail "Docker Hub refused the update of $DH_REPOSITORY: HTTP $status, $(reason)"

# Read it back: a field the endpoint ignored would still answer 200. A reply can lag, so try a few times.
# $(...) drops trailing newlines on both sides.
for wait in 0 2 5 10; do
  sleep "$wait"
  status="$(authed "$url")"
  if [ "$status" = 200 ] && [ "$(jq -r '.full_description // ""' "$tmp/reply.json")" = "$(cat "$DH_README")" ]; then
    echo "Updated the README of $DH_REPOSITORY from $DH_README"
    exit 0
  fi
done
[ "$status" = 200 ] || fail "Could not read $DH_REPOSITORY back: HTTP $status, $(reason)"
fail "Docker Hub accepted the update, but the README of $DH_REPOSITORY does not match $DH_README"

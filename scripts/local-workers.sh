#!/usr/bin/env bash
# Run both Workers on this machine for a local site (CONTRIBUTING.md, Accounts): the data Worker
# on port 8788 and the accounts Worker on 8787, with their databases in .wrangler-local. Leaves
# them running in the background and prints nothing but errors; SITE_ORIGIN is the site they answer.
set -euo pipefail
cd "$(dirname "$0")/.."
WRANGLER=wrangler@4.172.1
STATE="$PWD/.wrangler-local"
SITE_ORIGIN="${SITE_ORIGIN:-http://localhost:4321}"
export CI=1 WRANGLER_SEND_METRICS=false
mkdir -p "$STATE"

start() { # directory, database, port, debugger's port, then more settings
  local dir="$1" db="$2" port="$3" inspector="$4"
  shift 4
  (
    cd "workers/$dir"
    npx --yes "$WRANGLER" d1 migrations apply "$db" --local --persist-to "$STATE" > "$STATE/$dir.log" 2>&1
    [ "$dir" != data ] || [ -z "${SEED:-}" ] ||
      npx --yes "$WRANGLER" d1 execute "$db" --local --persist-to "$STATE" --file "$SEED" >> "$STATE/$dir.log" 2>&1
    nohup npx --yes "$WRANGLER" dev --port "$port" --inspector-port "$inspector" --persist-to "$STATE" \
      --var "SITE_ORIGIN:$SITE_ORIGIN" "$@" >> "$STATE/$dir.log" 2>&1 &
  )
  for _ in $(seq 1 60); do
    curl -fs -o /dev/null "http://localhost:$port/health" && return
    sleep 1
  done
  echo "The $dir Worker didn't start:" >&2
  tail -40 "$STATE/$dir.log" >&2
  exit 1
}

# The accounts Worker calls the data Worker, so that one is first.
start data commonhall-state 8788 9331
start accounts commonhall-accounts 8787 9330 --var RP_ID:localhost --var POLIS_KEY:only-for-local-testing-0123456789abcdef

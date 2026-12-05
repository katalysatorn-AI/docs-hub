#!/bin/sh
# Pull the latest docs-hub image from GHCR and recreate the container only when it changed.
# Run from cron, e.g.:  */2 * * * * /opt/stacks/docs/scripts/auto-update.sh
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
SERVICE=docs
LOG="${XDG_STATE_HOME:-$HOME/.local/state}/docs-hub-update.log"
mkdir -p "$(dirname "$LOG")"

# One run at a time.
exec 9>"${TMPDIR:-/tmp}/docs-hub-update.lock"
flock -n 9 || exit 0

cd "$DIR"
image=$(docker compose config --images "$SERVICE")
before=$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null || true)

if ! out=$(docker compose pull -q "$SERVICE" 2>&1); then
  echo "$(date -Is) pull failed: $out" >>"$LOG"
  exit 1
fi

after=$(docker image inspect -f '{{.Id}}' "$image")
[ "$before" = "$after" ] && exit 0

echo "$(date -Is) new image ${after#sha256:}; recreating $SERVICE" >>"$LOG"
docker compose up -d "$SERVICE" >>"$LOG" 2>&1
# Drop the replaced image if nothing else uses it.
[ -n "$before" ] && docker image rm "$before" >/dev/null 2>&1 || true

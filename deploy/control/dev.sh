#!/usr/bin/env bash
# Runs the local control plane: a throwaway Postgres and controld, both on
# 127.0.0.1. Emails are written to files instead of sent. Stops both when either
# exits or on Ctrl-C.
#
# Environment (all optional):
#   CONTROL_PORT      controld port                        default 4484
#   CONTROL_INTERNAL_PORT  controld's internal API, for ingest default 4485
#   CONTROL_DB_PORT   Postgres port                        default 4483
#   CONTROL_DB_DIR    Postgres data; empty for a temporary one
#                                            default .tools/control/db-<db port>
#   CONTROL_MAIL_DIR  where emails are written default .tools/control/mail-<port>
#   WEB_PORT          web app port; links and passkeys use
#                     http://localhost:<port>                 default 5180
#   CHAT_TOKEN_SECRET signs chat tokens; must match the gateway's
#                                    default from scripts/chat-secret.sh
#   TWO_FACTOR_KEY    seals two-factor secrets  default from scripts/two-factor-key.sh
#   DIRECTORY_RELAY_URL  relay the directory reads live channels from
#                                            default http://127.0.0.1:4480
#   VIEWER_HEARTBEAT  how often players report they are watching  default 30s
#   RELAY_SIGNING_KEY, RELAY_URL, RELAY_TOKEN_TTL, HLS_URL
#                     passed to controld for viewer tokens; see control/README.md
#   LIVEKIT_URL       the LiveKit server for Stage rooms  default ws://127.0.0.1:4473
#   LIVEKIT_API_KEY, LIVEKIT_API_SECRET  its API key and secret
#                     default devkey and scripts/stage-secret.sh, as deploy/stage/dev.sh
#   STAGE_FRONT_ROW_SEATS  front-row seats per stream, passed to controld  default 5
#   RECORD_S3_*, RECORD_PREFIX, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
#                     passed to controld for past broadcasts; see control/README.md
#   EMOTE_S3_*        passed to controld for channel emotes; see control/README.md
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
port="${CONTROL_PORT:-4484}"
internal_port="${CONTROL_INTERNAL_PORT:-4485}"
db_port="${CONTROL_DB_PORT:-4483}"
db_dir="${CONTROL_DB_DIR-$root/.tools/control/db-$db_port}"
mail_dir="${CONTROL_MAIL_DIR:-$root/.tools/control/mail-$port}"
web_port="${WEB_PORT:-5180}"
bin="$root/.tools/bin"

listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

for p in "$port" "$internal_port" "$db_port"; do
  if listening "$p"; then
    echo "control: port $p is already in use" >&2
    exit 1
  fi
done

mkdir -p "$bin"
(cd "$root/control" && go build -o "$bin/controld-$port" ./cmd/controld && go build -o "$bin/devdb-$db_port" ./cmd/devdb)

set -m
pids=()
cleanup() {
  trap - EXIT INT TERM HUP
  for pid in "${pids[@]}"; do
    kill -TERM -- "-$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

wait_for() {
  local name="$1" pid="$2"
  shift 2
  # The first run downloads Postgres.
  for _ in $(seq 1200); do
    kill -0 "$pid" 2>/dev/null || { echo "control: $name exited" >&2; exit 1; }
    "$@" && return
    sleep 0.1
  done
  echo "control: $name did not become ready" >&2
  exit 1
}

"$bin/devdb-$db_port" -port "$db_port" -dir "$db_dir" &
pids+=("$!")
wait_for Postgres "$!" listening "$db_port"

DATABASE_URL="postgres://postgres:postgres@127.0.0.1:$db_port/postgres?sslmode=disable" \
  CONTROL_ADDR="127.0.0.1:$port" \
  INTERNAL_ADDR="127.0.0.1:$internal_port" \
  PUBLIC_URL="http://localhost:$web_port" \
  MAIL_DIR="$mail_dir" \
  CHAT_TOKEN_SECRET="${CHAT_TOKEN_SECRET:-$("$root/scripts/chat-secret.sh")}" \
  TWO_FACTOR_KEY="${TWO_FACTOR_KEY:-$("$root/scripts/two-factor-key.sh")}" \
  LIVEKIT_URL="${LIVEKIT_URL:-ws://127.0.0.1:4473}" \
  LIVEKIT_API_KEY="${LIVEKIT_API_KEY:-devkey}" \
  LIVEKIT_API_SECRET="${LIVEKIT_API_SECRET:-$("$root/scripts/stage-secret.sh")}" \
  "$bin/controld-$port" &
pids+=("$!")
wait_for controld "$!" curl -fs -o /dev/null "http://127.0.0.1:$port/healthz"

echo "control: API on http://127.0.0.1:$port, internal API on http://127.0.0.1:$internal_port; open http://localhost:$web_port/account.html; emails in $mail_dir (Ctrl-C stops everything)"
wait -n || true
echo "control: a process exited; stopping the rest" >&2
exit 1

#!/usr/bin/env bash
# Runs the local stack: moq-relay, the test-pattern publisher and the web app,
# all on 127.0.0.1. Stops all three when any one exits or on Ctrl-C.
#
# Environment (all optional):
#   RELAY_PORT  relay port, UDP (QUIC) and TCP (HTTP)   default 4480
#   WEB_PORT    web app port                            default 5180
#   BROADCAST   test broadcast name                     default test.hang
#   RELAY_BIN   moq-relay binary                        default .tools/bin/moq-relay
#   MOQ_BIN     moq CLI binary                          default .tools/bin/moq
#   RELAY_SIGNING_KEY  a key from `moq auth generate --algorithm EdDSA`. The relay
#               then refuses anonymous sessions, as the managed relay does; the
#               test pattern publishes with a token for its broadcast, and the
#               web app fetches viewer tokens from controld (`make control` with
#               the same key; control/README.md)
#   RELAY_AUTH_PORT  the relay's auth server, with RELAY_SIGNING_KEY  default 4489
#   RELAY_METRICS_ADDR  the relay's internal listener, which serves /metrics,
#               such as 127.0.0.1:9101                  default none
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
relay_port="${RELAY_PORT:-4480}"
web_port="${WEB_PORT:-5180}"
broadcast="${BROADCAST:-test.hang}"
relay_bin="${RELAY_BIN:-$root/.tools/bin/moq-relay}"
moq_bin="${MOQ_BIN:-$root/.tools/bin/moq}"
# moq-dev binaries refuse to start with an unknown MOQ_* variable in their environment.
unset MOQ_BIN
relay_url="http://127.0.0.1:$relay_port"
signing_key="${RELAY_SIGNING_KEY:-}"
auth_port="${RELAY_AUTH_PORT:-4489}"

# Job control puts each background job in its own process group, so cleanup can
# stop a whole job (including the ffmpeg | moq pipeline) and nothing else.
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

relay_config="$root/dev/relay.toml"
relay_env=()
publisher_env=()
web_env=(VITE_RELAY_URL="$relay_url")
if [[ -n "$signing_key" ]]; then
  # moq auth serve answers the relay's checks: tokens only, nothing anonymous.
  "$moq_bin" auth serve --listen "127.0.0.1:$auth_port" --key "$signing_key" &
  pids+=("$!")
  relay_config="$root/dev/relay-auth.toml"
  relay_env=(MOQ_AUTH_URL="http://127.0.0.1:$auth_port/")
  publisher_env=(MOQ_CONNECT_TOKEN="$("$moq_bin" auth sign --key "$signing_key" --publish "$broadcast" --ttl 720h)")
  # The page asks controld, through Vite's /api proxy, for a token per viewer.
  web_env=(VITE_SESSION_URL=/api/session)
fi
if [[ -n "${RELAY_METRICS_ADDR:-}" ]]; then
  relay_env+=(MOQ_INTERNAL_LISTEN="$RELAY_METRICS_ADDR")
fi

env "${relay_env[@]}" MOQ_LISTEN="127.0.0.1:$relay_port" MOQ_WEB_HTTP_LISTEN="127.0.0.1:$relay_port" \
  "$relay_bin" "$relay_config" &
relay_pid="$!"
pids+=("$relay_pid")

for _ in $(seq 50); do
  kill -0 "$relay_pid" 2>/dev/null || { echo "dev: moq-relay exited" >&2; exit 1; }
  curl -fs -o /dev/null "$relay_url/certificate.sha256" && break
  sleep 0.2
done
curl -fsS -o /dev/null "$relay_url/certificate.sha256"

env "${publisher_env[@]}" MOQ_BIN="$moq_bin" "$root/scripts/publish-test-pattern.sh" "$relay_url" "$broadcast" &
pids+=("$!")

(
  cd "$root/web"
  exec env "${web_env[@]}" VITE_BROADCAST="$broadcast" \
    node_modules/.bin/vite --host 127.0.0.1 --port "$web_port" --strictPort
) &
pids+=("$!")

echo "dev: watch page at http://127.0.0.1:$web_port/ (Ctrl-C stops everything)"
wait -n || true
echo "dev: a process exited; stopping the rest" >&2
exit 1

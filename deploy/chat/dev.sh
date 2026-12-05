#!/usr/bin/env bash
# Runs the local chat stack: nats-server, the chat service and one Centrifugo
# gateway, all on 127.0.0.1. Stops all three when any one exits or on Ctrl-C.
#
# Environment (all optional):
#   CHAT_NATS_PORT     nats-server port                      default 4486
#   CHAT_GATEWAY_PORT  Centrifugo port (WebSocket clients)   default 4487
#   CHAT_SERVICE_PORT  chat service port (gateway only)      default 4488
#   CHAT_GATEWAY_METRICS_ADDR  Centrifugo's internal address, such as
#                      127.0.0.1:9105: /metrics and /health move there from
#                      the client port                       default none
#   CHAT_METRICS_ADDR  the chat service's metrics address    default none
#   WEB_PORT           web app allowed to connect            default 5180
#   CHAT_TOKEN_SECRET  verifies account tokens; must match controld's
#                                        default from scripts/chat-secret.sh
# chatd's own settings, such as CHAT_BLOCKLIST, are passed on to it.
#   CHAT_DATA_DIR      JetStream storage          default .tools/chat/<nats port>
#   NATS_SERVER_BIN    nats-server binary         default .tools/bin/nats-server
#   CENTRIFUGO_BIN     centrifugo binary          default .tools/bin/centrifugo
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
nats_port="${CHAT_NATS_PORT:-4486}"
gateway_port="${CHAT_GATEWAY_PORT:-4487}"
service_port="${CHAT_SERVICE_PORT:-4488}"
web_port="${WEB_PORT:-5180}"
data_dir="${CHAT_DATA_DIR:-$root/.tools/chat/$nats_port}"
nats_bin="${NATS_SERVER_BIN:-$root/.tools/bin/nats-server}"
centrifugo_bin="${CENTRIFUGO_BIN:-$root/.tools/bin/centrifugo}"
chatd="$root/.tools/bin/chatd-$service_port"
nats_url="nats://127.0.0.1:$nats_port"
service_url="http://127.0.0.1:$service_port"
gateway_url="http://127.0.0.1:$gateway_port"
secret="${CHAT_TOKEN_SECRET:-$("$root/scripts/chat-secret.sh")}"

listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# Fail early, so the readiness checks below cannot answer for someone else's server.
for port in "$nats_port" "$gateway_port" "$service_port"; do
  if listening "$port"; then
    echo "chat: port $port is already in use" >&2
    exit 1
  fi
done

(cd "$root/control" && go build -o "$chatd" ./chat/cmd/chatd)

# Job control puts each background job in its own process group, so cleanup can
# stop a whole job and nothing else.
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

# wait_for <name> <pid> <command...>: waits until the command succeeds.
wait_for() {
  local name="$1" pid="$2"
  shift 2
  for _ in $(seq 100); do
    kill -0 "$pid" 2>/dev/null || { echo "chat: $name exited" >&2; exit 1; }
    "$@" && return
    sleep 0.1
  done
  echo "chat: $name did not become ready" >&2
  exit 1
}

"$nats_bin" --addr 127.0.0.1 --port "$nats_port" --jetstream --store_dir "$data_dir" &
pids+=("$!")
wait_for nats-server "$!" listening "$nats_port"

CHAT_ADDR="127.0.0.1:$service_port" NATS_URL="$nats_url" "$chatd" &
pids+=("$!")
wait_for "the chat service" "$!" curl -fs -o /dev/null "$service_url/healthz"

# Centrifugo serves /metrics and /health on the client port unless it has an
# internal address for them.
health_url="$gateway_url/health"
internal=()
if [[ -n "${CHAT_GATEWAY_METRICS_ADDR:-}" ]]; then
  internal=(CENTRIFUGO_HTTP_SERVER_INTERNAL_ADDRESS="${CHAT_GATEWAY_METRICS_ADDR%:*}"
    CENTRIFUGO_HTTP_SERVER_INTERNAL_PORT="${CHAT_GATEWAY_METRICS_ADDR##*:}")
  health_url="http://$CHAT_GATEWAY_METRICS_ADDR/health"
fi
env "${internal[@]}" CENTRIFUGO_HTTP_SERVER_PORT="$gateway_port" \
  CENTRIFUGO_CLIENT_ALLOWED_ORIGINS="http://127.0.0.1:$web_port http://localhost:$web_port" \
  CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY="$secret" \
  CENTRIFUGO_RPC_PROXY_ENDPOINT="$service_url/centrifugo/rpc" \
  CENTRIFUGO_BROKER_NATS_URL="$nats_url" \
  "$centrifugo_bin" --config "$root/deploy/chat/centrifugo.json" &
pids+=("$!")
wait_for centrifugo "$!" curl -fs -o /dev/null "$health_url"

echo "chat: gateway at ws://127.0.0.1:$gateway_port/connection/websocket (Ctrl-C stops everything)"
wait -n || true
echo "chat: a process exited; stopping the rest" >&2
exit 1

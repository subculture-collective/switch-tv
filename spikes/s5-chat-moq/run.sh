#!/usr/bin/env bash
# Spike S5: chat over MoQ against chat over the WebSocket, under netem.
#
# Same layout as spike S1 part 3: unprivileged user, network and PID namespaces,
# so nothing touches the host network and every process dies with the script.
#
#   server netns: moq-relay, video publisher, nats-server, chat service,  10.250.0.1
#                 Centrifugo, the S5 bridge, the message sender
#   client netns: web server, browser                                    10.250.0.2
#
# tc netem is applied to the egress of both veth ends. Only the server <-> viewer
# leg is impaired: publishers and the sender stay on the server's loopback.
#
# Usage: run.sh <out-dir>
# Environment:
#   CELLS    live runs, "cell[:layout[:video|novideo]]"          default: the matrix
#   REPS     runs per live cell                                  default 3 (0 skips)
#   WINDOW   measured seconds per live run                       default 60
#   JOIN     cells for the late-join timing, "" skips            default "base d50 d150"
#   JOIN_N   cold starts per join cell and path                  default 10
#   DELETES  1 runs the moderator delete check first             default 1
#   RATE     chat messages a second                              default 10
#   TCP_CC   TCP congestion control in both namespaces           default: inherited
# Needs: web/node_modules (npm ci), .tools/bin (scripts/install-moq.sh and
# scripts/install-chat.sh), the bridge built (see README.md), Go, ffmpeg,
# iproute2, unshare, nsenter, Playwright's Chromium.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$(mkdir -p "${1:?usage: run.sh <out-dir>}" && cd "$1" && pwd)"
bridge="$here/bridge/target/release/s5-chat-bridge"
server_ip=10.250.0.1
client_ip=10.250.0.2
relay_port=4820
nats_port=4821
chat_port=4822
gateway_port=4823
web_port=4824
export PATH="$PATH:/usr/sbin:/sbin"

if [[ -z "${S5_INSIDE:-}" ]]; then
  for tool in ip tc unshare nsenter ffmpeg node curl go; do
    command -v "$tool" >/dev/null || { echo "run: missing $tool" >&2; exit 1; }
  done
  [[ -x "$bridge" ]] || { echo "run: build the bridge first, see README.md" >&2; exit 1; }
  (cd "$root/control" && go build -o "$out/chatd" ./chat/cmd/chatd)
  # The page is built from a copy that can see web/node_modules.
  rm -rf "$out/page-src"
  cp -r "$here/page" "$out/page-src"
  ln -s "$root/web/node_modules" "$out/page-src/node_modules"
  (cd "$out/page-src" && node node_modules/vite/bin/vite.js build --outDir "$out/web-dist" \
    --emptyOutDir --logLevel warn)
  S5_NODE="$(node -p process.execPath)"
  export S5_NODE
  exec env S5_INSIDE=1 unshare --user --map-root-user --net --pid --fork --mount-proc --kill-child \
    bash "$here/run.sh" "$out"
fi

# From here on: root inside the new namespaces only.
ip link set lo up
unshare --net sleep infinity &
client=$!
for _ in $(seq 50); do
  [[ "$(readlink "/proc/$client/ns/net")" != "$(readlink /proc/self/ns/net)" ]] && break
  sleep 0.1
done
in_client() { nsenter -t "$client" -n "$@"; }

ip link add veth-srv type veth peer name veth-cli netns "$client"
ip addr add "$server_ip/24" dev veth-srv
# Without segmentation offload netem delays and drops single packets, TCP and QUIC alike.
ip link set veth-srv gso_max_segs 1 up
in_client ip link set lo up
in_client ip addr add "$client_ip/24" dev veth-cli
in_client ip link set veth-cli gso_max_segs 1 up

if [[ -n "${TCP_CC:-}" ]]; then
  echo "$TCP_CC" >/proc/sys/net/ipv4/tcp_congestion_control
  in_client bash -c "echo $TCP_CC >/proc/sys/net/ipv4/tcp_congestion_control"
fi
tcp_cc="$(cat /proc/sys/net/ipv4/tcp_congestion_control)"

# wait_for <name> <pid> <command...>: waits until the command succeeds.
wait_for() {
  local name="$1" pid="$2"
  shift 2
  for _ in $(seq 100); do
    kill -0 "$pid" 2>/dev/null || { echo "run: $name exited, see $out/$name.log" >&2; exit 1; }
    "$@" >/dev/null 2>&1 && return
    sleep 0.2
  done
  echo "run: $name did not become ready" >&2
  exit 1
}
listening() { (exec 3<>"/dev/tcp/$1/$2"); }

relay_url="http://$server_ip:$relay_port"
nats_url="nats://$server_ip:$nats_port"
service_url="http://127.0.0.1:$chat_port"
gateway_ws="ws://$server_ip:$gateway_port/connection/websocket"

MOQ_LISTEN="$server_ip:$relay_port" MOQ_WEB_HTTP_LISTEN="$server_ip:$relay_port" MOQ_QUIC_GSO=false \
  "$root/.tools/bin/moq-relay" "$root/dev/relay.toml" >"$out/relay.log" 2>&1 &
wait_for relay "$!" curl -fs "$relay_url/certificate.sha256"
cert="$(curl -fsS "$relay_url/certificate.sha256")"

# Spike S1's publisher, with the clock drawn into the video. The pinned moq binary
# now refuses the MOQ_BIN variable that script reads, so a copy unsets it.
sed 's/^moq=.*/&\nunset MOQ_BIN/' "$root/spikes/s1-impairment/publish-barcode.sh" >"$out/publish-barcode.sh"
MOQ_BIN="$root/.tools/bin/moq" bash "$out/publish-barcode.sh" "$relay_url" s1.hang \
  >"$out/publisher.log" 2>&1 &
publisher=$!

"$root/.tools/bin/nats-server" --addr "$server_ip" --port "$nats_port" --jetstream \
  --store_dir "$(mktemp -d "$out/nats.XXXXXX")" >"$out/nats.log" 2>&1 &
wait_for nats "$!" listening "$server_ip" "$nats_port"

CHAT_ADDR="127.0.0.1:$chat_port" NATS_URL="$nats_url" "$out/chatd" >"$out/chatd.log" 2>&1 &
wait_for chatd "$!" curl -fs "$service_url/healthz"

CENTRIFUGO_HTTP_SERVER_ADDRESS="$server_ip" CENTRIFUGO_HTTP_SERVER_PORT="$gateway_port" \
  CENTRIFUGO_CLIENT_ALLOWED_ORIGINS="http://127.0.0.1:$web_port" \
  CENTRIFUGO_CLIENT_PROXY_CONNECT_ENDPOINT="$service_url/centrifugo/connect" \
  CENTRIFUGO_RPC_PROXY_ENDPOINT="$service_url/centrifugo/rpc" \
  CENTRIFUGO_BROKER_NATS_URL="$nats_url" \
  "$root/.tools/bin/centrifugo" --config "$root/deploy/chat/centrifugo.json" \
  >"$out/centrifugo.log" 2>&1 &
wait_for centrifugo "$!" curl -fs "http://$server_ip:$gateway_port/health"

"$bridge" "$relay_url" "$nats_url" s5.chat test.hang >"$out/bridge.log" 2>&1 &
bridge_pid=$!
wait_for bridge "$bridge_pid" grep -q publishing "$out/bridge.log"

(cd "$root/web" && exec nsenter -t "$client" -n "$S5_NODE" node_modules/vite/bin/vite.js preview \
  --host 127.0.0.1 --port "$web_port" --strictPort --outDir "$out/web-dist") >"$out/web.log" 2>&1 &
wait_for web "$!" in_client curl -fs "http://127.0.0.1:$web_port/"
sleep 3
kill -0 "$publisher" 2>/dev/null || { echo "run: publisher exited, see $out/publisher.log" >&2; exit 1; }

urls=(--page "http://127.0.0.1:$web_port/" --relay "https://$server_ip:$relay_port" --ws "$gateway_ws"
  --cert "$cert")

if [[ "${DELETES:-1}" == 1 ]]; then
  in_client "$S5_NODE" "$here/deletes.mjs" "${urls[@]}" --nats "$nats_url" --out "$out/deletes"
fi

"$S5_NODE" "$here/chat.mjs" "$gateway_ws" "${RATE:-10}" >"$out/sender.log" 2>&1 &
sender=$!
# Past 50 messages of history before the first join.
sleep "$((60 / ${RATE:-10} + 2))"

# netem arguments per cell; the same on both ends.
netem_args() {
  case "$1" in
    base) echo "" ;;
    d50) echo "delay 50ms" ;;
    d150) echo "delay 150ms" ;;
    d50-l1) echo "delay 50ms loss 1%" ;;
    d50-l3) echo "delay 50ms loss 3%" ;;
    d50-l5) echo "delay 50ms loss 5%" ;;
    d50-j20o) echo "delay 50ms 20ms rate 100mbit" ;;
    # A bandwidth limit with a deep queue, around the 3 Mbps video.
    d50-bw4) echo "delay 50ms rate 4mbit limit 200" ;;
    d50-bw2.5) echo "delay 50ms rate 2.5mbit limit 200" ;;
    *) echo "run: unknown cell $1" >&2; return 1 ;;
  esac
}
impair() {
  local args dev
  args="$(netem_args "$1")"
  for dev in veth-srv veth-cli; do
    local at=()
    [[ "$dev" == veth-cli ]] && at=(nsenter -t "$client" -n)
    "${at[@]}" tc qdisc del dev "$dev" root 2>/dev/null || true
    # shellcheck disable=SC2086 # netem arguments are separate words
    "${at[@]}" tc qdisc add dev "$dev" root netem limit 10000 $args
  done
}

# measure <mode> <cell> <layout> <video 0|1> <label>
measure() {
  local mode="$1" cell="$2" layout="$3" video="$4" label="$5"
  local name="$mode-$cell-$layout-v$video-$tcp_cc-$label"
  impair "$cell"
  in_client "$S5_NODE" "$here/measure.mjs" --mode "$mode" "${urls[@]}" --cell "$cell" \
    --netem "$(netem_args "$cell")" --layout "$layout" --video "$video" \
    --window "${WINDOW:-60}" --count "${JOIN_N:-10}" --load "$(cut -d' ' -f1 /proc/loadavg)" \
    --tcp-cc "$tcp_cc" --out "$out/$name" || echo "run: $name failed" >&2
  {
    echo "# server -> client"
    tc -s qdisc show dev veth-srv
    echo "# client -> server"
    in_client tc -s qdisc show dev veth-cli
  } >"$out/$name.tc.txt"
  for pid in "$publisher" "$sender" "$bridge_pid"; do
    kill -0 "$pid" 2>/dev/null || { echo "run: a server process exited, see $out/*.log" >&2; exit 1; }
  done
}

matrix="base d50 d150 d50-l1 d50-l3 d50-l5 d50-j20o"
cells="${CELLS-$matrix}"
for spec in ${JOIN-base d50 d150}; do
  measure join "$spec" all 0 1
done
# Repetitions form the outer loop, so changes in host load spread over all cells.
for rep in $(seq 1 "${REPS:-3}"); do
  for spec in $cells; do
    IFS=: read -r cell layout video <<<"$spec"
    [[ "${video:-video}" == video ]] && video=1 || video=0
    measure live "$cell" "${layout:-log}" "$video" "$rep"
  done
done
echo "run: done, results in $out"

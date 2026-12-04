#!/usr/bin/env bash
# Spike S1 part 3: MoQ playback under delay, jitter and packet loss.
#
# Everything runs inside new, unprivileged user, network and PID namespaces, so
# nothing touches the host network and every process dies when the script exits:
#
#   server netns: moq-relay, publisher     10.250.0.1  veth-srv
#   client netns: web app, browser         10.250.0.2  veth-cli
#
# tc netem is applied to the egress of both veth ends, so each direction of the
# relay <-> browser path gets the delay, jitter and loss. The publisher reaches
# the relay over the server namespace's loopback, which is never impaired.
#
# Usage: run.sh <out-dir>
# Environment:
#   CELLS    space-separated cells, "name[@player-delay]"  default: the matrix
#   REPS     steady-state runs per cell                    default 3 (0 skips)
#   WINDOW   measured seconds per run                      default 60
#   TTFF_N   cold starts per cell                          default 10 (0 skips)
#   BROWSER  chromium or firefox                           default chromium
#   SHOTS    screenshots per run, for checking by eye      default 0
#   RELAY_CC relay congestion control: delay or loss       default delay (BBRv3)
#   RELAY_GSO relay UDP segmentation offload: true or false default false
# Needs: web/node_modules (npm ci), .tools/bin (scripts/install-moq.sh), ffmpeg,
# iproute2 (ip, tc), unshare, nsenter, Playwright browsers.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$(mkdir -p "${1:?usage: run.sh <out-dir>}" && cd "$1" && pwd)"
relay_port="${RELAY_PORT:-25480}"
web_port="${WEB_PORT:-25180}"
relay_ip=10.250.0.1
client_ip=10.250.0.2
export PATH="$PATH:/usr/sbin:/sbin"

if [[ -z "${S1_INSIDE:-}" ]]; then
  for tool in ip tc unshare nsenter ffmpeg node curl; do
    command -v "$tool" >/dev/null || { echo "run: missing $tool" >&2; exit 1; }
  done
  # An https relay URL: the harness pins the relay's self-signed certificate
  # itself, so the player skips the dev-only plain-HTTP fingerprint fetch.
  (cd "$root/web" && VITE_RELAY_URL="https://$relay_ip:$relay_port" VITE_BROADCAST=s1.hang \
    node node_modules/vite/bin/vite.js build --outDir "$out/web-dist" --emptyOutDir --logLevel warn)
  S1_NODE="$(node -p process.execPath)"
  export S1_NODE
  exec env S1_INSIDE=1 unshare --user --map-root-user --net --pid --fork --mount-proc --kill-child \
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
ip addr add "$relay_ip/24" dev veth-srv
ip link set veth-srv up
in_client ip link set lo up
in_client ip addr add "$client_ip/24" dev veth-cli
in_client ip link set veth-cli up

# With GSO on, the relay hands the veth multi-datagram super-packets, which
# netem would delay and drop whole. So it is off by default; with RELAY_GSO=true
# a tbf qdisc above netem splits them back into datagrams.
gso="${RELAY_GSO:-false}"
MOQ_LISTEN="$relay_ip:$relay_port" MOQ_WEB_HTTP_LISTEN="$relay_ip:$relay_port" \
  MOQ_QUIC_GSO="$gso" MOQ_QUIC_CONGESTION_CONTROL="${RELAY_CC:-delay}" \
  "$root/.tools/bin/moq-relay" "$root/dev/relay.toml" >"$out/relay.log" 2>&1 &
relay=$!
for _ in $(seq 50); do
  kill -0 "$relay" 2>/dev/null || { echo "run: moq-relay exited, see $out/relay.log" >&2; exit 1; }
  curl -fs -o /dev/null "http://$relay_ip:$relay_port/certificate.sha256" && break
  sleep 0.2
done
cert="$(curl -fsS "http://$relay_ip:$relay_port/certificate.sha256")"

MOQ_BIN="$root/.tools/bin/moq" "$here/publish-barcode.sh" "http://$relay_ip:$relay_port" s1.hang \
  >"$out/publisher.log" 2>&1 &
publisher=$!

(cd "$root/web" && exec nsenter -t "$client" -n "$S1_NODE" node_modules/vite/bin/vite.js preview \
  --host 127.0.0.1 --port "$web_port" --strictPort --outDir "$out/web-dist") >"$out/web.log" 2>&1 &
for _ in $(seq 50); do
  in_client curl -fs -o /dev/null "http://127.0.0.1:$web_port/" && break
  sleep 0.2
done
sleep 3
kill -0 "$publisher" 2>/dev/null || { echo "run: publisher exited, see $out/publisher.log" >&2; exit 1; }

# netem arguments per cell; the same on both ends.
netem_args() {
  case "$1" in
    base) echo "" ;;
    d50) echo "delay 50ms" ;;
    d150) echo "delay 150ms" ;;
    d50-l1) echo "delay 50ms loss 1%" ;;
    d50-l3) echo "delay 50ms loss 3%" ;;
    d50-l5) echo "delay 50ms loss 5%" ;;
    d150-l5) echo "delay 150ms loss 5%" ;;
    # netem's jitter alone reorders packets heavily; with a rate (far above the
    # stream's 3 Mbps) it keeps them in order.
    d50-j20) echo "delay 50ms 20ms" ;;
    d50-j20o) echo "delay 50ms 20ms rate 100mbit" ;;
    *) echo "run: unknown cell $1" >&2; return 1 ;;
  esac
}
impair() {
  local args
  args="$(netem_args "$1")"
  netem_on veth-srv "$args"
  in_client bash -c "$(declare -f netem_on); gso=$gso; netem_on veth-cli '$args'"
}
netem_on() {
  local dev="$1" at=(root)
  tc qdisc del dev "$dev" root 2>/dev/null || true
  if [[ "$gso" == true ]]; then
    # A burst of one frame makes tbf segment anything larger; 1 Gbps never limits.
    tc qdisc add dev "$dev" root handle 1: tbf rate 1gbit burst 1600 limit 10000000
    at=(parent 1:1)
  fi
  # shellcheck disable=SC2086 # netem arguments are separate words
  tc qdisc add dev "$dev" "${at[@]}" netem limit 10000 $2
}

# measure <mode> <cell> <player-delay> <run-label>
measure() {
  local mode="$1" cell="$2" delay="$3" label="$4"
  local name="${BROWSER:-chromium}-$cell-$delay-$mode-$label"
  [[ "${RELAY_CC:-delay}" == delay ]] || name="$name-cc${RELAY_CC}"
  [[ "$gso" == false ]] || name="$name-gso"
  impair "$cell"
  local load
  load="$(cut -d' ' -f1 /proc/loadavg)"
  in_client "$S1_NODE" "$here/measure.mjs" --mode "$mode" --url "http://127.0.0.1:$web_port/" \
    --cert "$cert" --browser "${BROWSER:-chromium}" --delay "$delay" --cell "$cell" \
    --netem "$(netem_args "$cell")" --window "${WINDOW:-60}" --count "${TTFF_N:-10}" \
    --shots "${SHOTS:-0}" --load "$load" --relay-cc "${RELAY_CC:-delay}" --relay-gso "$gso" --out "$out/$name" ||
    echo "run: $name failed" >&2
  {
    echo "# server -> client"
    tc -s qdisc show dev veth-srv
    echo "# client -> server"
    in_client tc -s qdisc show dev veth-cli
    echo "# ping"
    in_client ping -c 20 -i 0.2 -q "$relay_ip" || true
  } >"$out/$name.tc.txt"
  kill -0 "$publisher" 2>/dev/null || { echo "run: publisher exited, see $out/publisher.log" >&2; exit 1; }
}

cells="${CELLS:-base d50 d150 d50-l1 d50-l3 d50-l5 d50-j20 d150-l5}"
reps="${REPS:-3}"
# Repetitions form the outer loop, so changes in host load spread over all cells.
for rep in $(seq 1 "$reps"); do
  for spec in $cells; do
    delay=auto
    [[ "$spec" == *@* ]] && delay="${spec#*@}"
    measure steady "${spec%@*}" "$delay" "$rep"
  done
done
if [[ "${TTFF_N:-10}" != 0 ]]; then
  for spec in $cells; do
    delay=auto
    [[ "$spec" == *@* ]] && delay="${spec#*@}"
    measure ttff "${spec%@*}" "$delay" 1
  done
fi
echo "run: done, results in $out"

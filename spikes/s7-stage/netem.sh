#!/usr/bin/env bash
# Guest-to-guest delay through LiveKit under netem. Same layout as spike S1 part 3
# and S5: unprivileged user, network and PID namespaces, so the host network is
# untouched and every process dies with the script.
#
#   server netns: livekit-server, the S7 page server   10.251.0.1
#   client netns: Chromium with both guests            10.251.0.2
#
# netem applies the same delay and loss to both veth ends. Both guests sit in the
# client namespace, so a frame crosses the link twice: guest a -> SFU -> guest b.
# "50 ms" therefore stands for two guests that are each 50 ms one way from the SFU.
#
# Usage: netem.sh <cell> [<cell> ...]   cells: d25, d50, d100, d50l1, d50l3, base (no netem;
# it failed to connect when run first, and loopback is covered by run.sh mesh)
# Environment: S7_WINDOW seconds to sample (60), S7_CODEC (vp8).
# Results: .tools/s7/result-netem-<cell>.json
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$root/.tools/s7"
server_ip=10.251.0.1
client_ip=10.251.0.2
export PATH="$PATH:/usr/sbin:/sbin"
export LK_NO_SKILLS_PROMPT=1

if [[ -z "${S7_INSIDE:-}" ]]; then
  mkdir -p "$out"
  (cd "$here" && node "$root/web/node_modules/vite/bin/vite.js" build page --outDir "$out/page-dist" \
    --emptyOutDir --logLevel error)
  S7_NODE="$(node -p process.execPath)" S7_INSIDE=1 exec unshare --user --map-root-user --net --pid --fork \
    --mount-proc --kill-child bash "$here/netem.sh" "$@"
fi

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
ip link set veth-srv gso_max_segs 1 up
in_client ip link set lo up
in_client ip addr add "$client_ip/24" dev veth-cli
in_client ip link set veth-cli gso_max_segs 1 up

umask 077
secret="$(openssl rand -hex 24)"
printf 's7dev: %s\n' "$secret" >"$out/keys"
umask 022
sed -e "s/127\.0\.0\.1\/32/$server_ip\/32/" -e "s/127\.0\.0\.1/$server_ip/g" -e "s/\[lo\]/[veth-srv]/" \
  -e '/enable_loopback_candidate/d' "$here/livekit.yaml" >"$out/livekit-netem.yaml"
LIVEKIT_KEYS="$(cat "$out/keys")" "$root/.tools/livekit/server/livekit-server" --config "$out/livekit-netem.yaml" \
  >"$out/livekit-netem.log" 2>&1 &
(cd "$here" && exec "$S7_NODE" "$root/web/node_modules/vite/bin/vite.js" preview page --outDir "$out/page-dist" \
  --host "$server_ip" --port 4511 --strictPort) >"$out/page-netem.log" 2>&1 &
for _ in $(seq 100); do
  in_client curl -fs "http://$server_ip:4550/" >/dev/null 2>&1 && in_client curl -fs "http://$server_ip:4511/" >/dev/null 2>&1 && break
  sleep 0.2
done

token() {
  "$root/.tools/livekit/lk/lk" token create --api-key s7dev --api-secret "$secret" --join --room "s7-$2" \
    --identity "$1" --valid-for 1h --json 2>/dev/null |
    "$S7_NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).access_token))'
}

for cell in "$@"; do
  case "$cell" in
  base) netem="" ;;
  d25) netem="delay 25ms" ;;
  d50) netem="delay 50ms" ;;
  d100) netem="delay 100ms" ;;
  d50l1) netem="delay 50ms loss 1%" ;;
  d50l3) netem="delay 50ms loss 3%" ;;
  *) echo "netem: unknown cell $cell" >&2; exit 2 ;;
  esac
  tc qdisc del dev veth-srv root 2>/dev/null || true
  in_client tc qdisc del dev veth-cli root 2>/dev/null || true
  if [[ -n $netem ]]; then
    tc qdisc add dev veth-srv root netem $netem limit 10000
    in_client tc qdisc add dev veth-cli root netem $netem limit 10000
  fi
  in_client "$S7_NODE" "$here/measure.mjs" --page "http://$server_ip:4511/" --lk "ws://$server_ip:4550" \
    --tokens "$(token guest-a "$cell"),$(token guest-b "$cell")" --label "netem-$cell${netem:+ ($netem)}" \
    --window "${S7_WINDOW:-60}" --codec "${S7_CODEC:-vp8}" >"$out/result-netem-$cell.json"
  echo "netem: $cell done"
done

#!/usr/bin/env bash
# Spike S6: what happens to viewers who join late, and to the publisher after the
# last viewer leaves. One publisher sends the synthetic test pattern under a
# random broadcast name, then:
#   1. one `moq` CLI viewer watches all the way through;
#   2. the switch-tv player joins four times in headless Chromium;
#   3. the CLI joins three more times;
#   4. everyone leaves for 45 s, and the publisher's connections are counted.
#
# Usage: joins.sh <relay-url> [moq flags...]
#        moq flags apply to the publisher and every CLI viewer, for example
#        --connect-tls-insecure or --connect-version moq-transport-18.
# Environment: SUB_URL (viewers' URL, when they need another token; default the
# relay URL), WEB_PORT (default 5700), CERT_SHA256 (see player.mjs), OUT.
set -uo pipefail

relay="${1:?usage: joins.sh <relay-url> [moq flags...]}"
shift
flags=("$@")
viewers="${SUB_URL:-$relay}"
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="${OUT:-$(mktemp -d)}"
web_port="${WEB_PORT:-5700}"
moq="$root/.tools/bin/moq"
broadcast="s6-$(head -c8 /dev/urandom | od -An -tx1 | tr -d ' \n').hang"
mkdir -p "$out"
redact() { sed -u -E 's/eyJ[A-Za-z0-9_.-]+/<token>/g; s/\x1b\[[0-9;]*m//g'; }
watch() { "$moq" --connect "$viewers" --broadcast "$broadcast" "${flags[@]}" export ts; }
frames() {
  ffprobe -v error -select_streams v -count_packets -show_entries stream=nb_read_packets \
    -of csv=p=0 "$1" 2>/dev/null | head -1
}
connections() { grep -c 'moq_tokio::client: connected version=' "$out/publisher.log"; }

# Job control puts each background job in its own process group.
set -m
pids=()
cleanup() {
  trap - EXIT INT TERM
  for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null; done
  wait 2>/dev/null
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "date:      $(date -u +%FT%TZ)"
echo "relay:     $(redact <<<"$relay")"
echo "broadcast: $broadcast"
echo "output:    $out"

# The publisher script takes no moq flags, so a wrapper adds them.
printf '#!/usr/bin/env bash\nexec %q %s "$@"\n' "$moq" "${flags[*]-}" >"$out/moq"
chmod +x "$out/moq"
RUST_LOG=info MOQ_BIN="$out/moq" "$root/scripts/publish-test-pattern.sh" "$relay" "$broadcast" \
  > >(redact >"$out/publisher.log") 2>&1 &
pids+=("$!")
(cd "$root/web" && exec node_modules/.bin/vite --host 127.0.0.1 --port "$web_port" --strictPort) \
  >"$out/vite.log" 2>&1 &
pids+=("$!")
sleep 5

watch >"$out/holding.ts" 2> >(redact >"$out/holding.log") &
holding=$!
pids+=("$holding")
sleep 8

for i in 1 2 3 4; do
  timeout 70 node "$here/player.mjs" "http://127.0.0.1:$web_port" "$viewers" "$broadcast" 6 \
    >"$out/browser$i.json" 2>"$out/browser$i.log"
  node -e 'const r = require(process.argv[1]);
    console.log(`browser viewer ${process.argv[2]}: ${r.playing ? `picture after ${r.startupMs} ms` : "no picture in 30 s"}`)' \
    "$(realpath "$out/browser$i.json")" "$i" || echo "browser viewer $i: the player run failed"
done

for i in 1 2 3; do
  timeout -s INT 12 "$moq" --connect "$viewers" --broadcast "$broadcast" "${flags[@]}" export ts \
    >"$out/late$i.ts" 2> >(redact >"$out/late$i.log")
  echo "late CLI viewer $i: $(frames "$out/late$i.ts") video frames in 12 s"
done

kill -INT -- "-$holding" 2>/dev/null
wait "$holding" 2>/dev/null
echo "holding CLI viewer: $(frames "$out/holding.ts") video frames"
echo "publisher connections with viewers present: $(connections)"
sleep 45
echo "publisher connections after 45 s with no viewer: $(connections)"
grep -E ' WARN | ERROR ' "$out/publisher.log" | cut -c29-200 | head -5 || true

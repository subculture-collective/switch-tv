#!/usr/bin/env bash
# Spike S6: publishes the synthetic test pattern to a relay under a random
# broadcast name, reads it back with the pinned `moq` CLI, then plays it with the
# switch-tv player in headless Chromium. Stops everything it started.
#
# Usage: interop.sh <relay-url> [out-dir]
# Needs: scripts/install-moq.sh, web/node_modules with Playwright's Chromium, ffmpeg.
# Environment: SUB_URL (the readers' URL, when they need another token; default the
# relay URL), WEB_PORT (default 5700), CERT_SHA256 (see player.mjs).
#
# The relay URL may carry a token in its path. It is passed on the command line to
# the processes started here and is not written to the output.
set -uo pipefail

relay="${1:?usage: interop.sh <relay-url> [out-dir]}"
viewers="${SUB_URL:-$relay}"
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../.."
out="${2:-$(mktemp -d)}"
web_port="${WEB_PORT:-5700}"
moq="$root/.tools/bin/moq"
broadcast="s6-$(head -c8 /dev/urandom | od -An -tx1 | tr -d ' \n').hang"
mkdir -p "$out"
redact() { sed -u -E 's/eyJ[A-Za-z0-9_.-]+/<token>/g; s/\x1b\[[0-9;]*m//g'; }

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

RUST_LOG=info "$root/scripts/publish-test-pattern.sh" "$relay" "$broadcast" > >(redact >"$out/publisher.log") 2>&1 &
pids+=("$!")
publisher=$!
sleep 5

echo "--- moq fetch catalog.json"
timeout 15 "$moq" --connect "$viewers" --broadcast "$broadcast" fetch catalog.json \
  >"$out/catalog.json" 2> >(redact >"$out/fetch.log")
echo "exit $?"
head -c 300 "$out/catalog.json"; echo

echo "--- moq export ts, 15 s"
timeout -s INT 15 "$moq" --connect "$viewers" --broadcast "$broadcast" export ts \
  >"$out/subscriber.ts" 2> >(redact >"$out/subscriber.log")
ffprobe -v error -count_packets -show_entries stream=codec_name,width,height,nb_read_packets \
  -of compact "$out/subscriber.ts" 2>&1 | sort -u | head -4

echo "--- switch-tv player in headless Chromium"
(cd "$root/web" && exec node_modules/.bin/vite --host 127.0.0.1 --port "$web_port" --strictPort) \
  >"$out/vite.log" 2>&1 &
pids+=("$!")
for _ in $(seq 50); do curl -fs -o /dev/null "http://127.0.0.1:$web_port/e2e/blank.html" && break; sleep 0.2; done
node "$here/player.mjs" "http://127.0.0.1:$web_port" "$viewers" "$broadcast" 15 "$out/player.png"
echo "player exit $?"

echo "--- publisher still running: $(kill -0 "$publisher" 2>/dev/null && echo yes || echo no)"
grep -E "connected version|WARN|ERROR" "$out/publisher.log" | cut -c29-250 | head -8 || true

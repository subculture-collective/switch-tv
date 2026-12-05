#!/usr/bin/env bash
# The ingest gateway: `moq import` listeners (spike S3) that accept SRT and WHIP
# from streamers and publish each stream to the relay as a MoQ broadcast. A
# listener bridges one broadcast, so every stream gets its own SRT process and
# WHIP process on its own ports. Stops all of them when any one exits or on
# Ctrl-C. Streamer settings and limits: services/ingest/README.md.
#
# Usage: ingest.sh [broadcast:srt-port:whip-port ...]   default live.hang:4481:4482
# The SRT port is UDP. The WHIP port is TCP for HTTP and UDP for media.
#
# Environment (all optional):
#   RELAY_URL           relay to publish to            default http://127.0.0.1:4480
#   INGEST_BIND         IPv4 address to listen on      default 127.0.0.1
#   INGEST_CORS_ORIGIN  browser origin allowed to publish over WHIP (OBS needs none)
#   MOQ_BIN             moq CLI binary                 default .tools/bin/moq
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
relay_url="${RELAY_URL:-http://127.0.0.1:4480}"
bind="${INGEST_BIND:-127.0.0.1}"
moq="${MOQ_BIN:-$root/.tools/bin/moq}"
# moq refuses to start with an unknown MOQ_* variable in its environment.
unset MOQ_BIN
cors=()
if [[ -n "${INGEST_CORS_ORIGIN:-}" ]]; then
  cors=(--cors-origin "$INGEST_CORS_ORIGIN")
fi

streams=("$@")
((${#streams[@]})) || streams=(live.hang:4481:4482)
for stream in "${streams[@]}"; do
  [[ "$stream" =~ ^[^:]+\.hang:[0-9]+:[0-9]+$ ]] || {
    echo "ingest: want <name>.hang:<srt-port>:<whip-port>, got '$stream'" >&2
    exit 2
  }
done

# Job control puts each listener in its own process group, as in scripts/dev.sh.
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

for stream in "${streams[@]}"; do
  IFS=: read -r name srt_port whip_port <<<"$stream"

  "$moq" --connect "$relay_url" --broadcast "$name" \
    import srt --listen "$bind:$srt_port" --latency 120ms &
  pids+=("$!")

  # moq-cli 0.14.20 called this `import rtc`.
  "$moq" --connect "$relay_url" --broadcast "$name" \
    import webrtc --listen "$bind:$whip_port" --udp-bind "$bind:$whip_port" "${cors[@]}" &
  pids+=("$!")

  echo "ingest: $name  SRT srt://$bind:$srt_port?streamid=$name  WHIP http://$bind:$whip_port/$name"
done

wait -n || true
echo "ingest: a listener exited; stopping the rest" >&2
exit 1

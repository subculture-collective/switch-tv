#!/usr/bin/env bash
# The transcoder (spike S3): one `moq transcode` process per live stream. It
# publishes <name>/transcode.hang, a catalog with 720p, 480p and 360p H.264
# rungs plus the source's own video and audio. Rungs encode only while watched.
# `moq transcode` exits when its stream ends, so each one is started again and
# waits for the next. Stops them all on Ctrl-C. Details: README.md here.
#
# Usage: transcode.sh [broadcast[:source-only] ...]   default live.hang
# A source-only stream gets no transcoder: viewers watch <name> itself.
#
# Environment (all optional):
#   RELAY_URL          relay to read from and publish to   default http://127.0.0.1:4480
#   TRANSCODE_ENCODER  auto (hardware first, else OpenH264 in software),
#                      hardware, software, vaapi, ...      default auto
#   MOQ_BIN            moq CLI built with transcode        default .tools/transcode/bin/moq
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
relay_url="${RELAY_URL:-http://127.0.0.1:4480}"
encoder="${TRANSCODE_ENCODER:-auto}"
moq="${MOQ_BIN:-$root/.tools/transcode/bin/moq}"
# Newer builds of the CLI reject MOQ_ variables they do not know.
unset MOQ_BIN
# Rungs taller than the source are dropped, and so is a same-height rung unless
# the source is known to use more bits. So a 720p source is its own 720p rung,
# and a 1080p source keeps 1080p and gains all three.
ladder=(--rung 720:3500000 --rung 480:1500000 --rung 360:800000)

streams=("$@")
((${#streams[@]})) || streams=(live.hang)
for stream in "${streams[@]}"; do
  [[ "$stream" =~ ^[^:]+\.hang(:source-only)?$ ]] || {
    echo "transcode: want <name>.hang or <name>.hang:source-only, got '$stream'" >&2
    exit 2
  }
done

names=()
for stream in "${streams[@]}"; do
  if [[ "$stream" == *:source-only ]]; then
    echo "transcode: ${stream%:*} is source-only; not transcoding"
  else
    names+=("$stream")
  fi
done
((${#names[@]})) || exit 0

"$moq" --connect "$relay_url" --broadcast probe.hang transcode --help >/dev/null 2>&1 || {
  echo "transcode: $moq has no transcode command; run services/transcode/build-moq.sh" >&2
  exit 1
}

# Job control puts each stream's loop in its own process group, as in scripts/dev.sh.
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

# transcode_stream <name>: serve one stream's ladder, again after every exit.
transcode_stream() {
  while true; do
    # QUIC only: a dial that fails (relay not up yet) otherwise falls back to
    # WebSocket, and moving back to QUIC later cuts off whoever is watching a rung.
    "$moq" --connect "$relay_url" --connect-websocket-enabled=false --broadcast "$1" \
      transcode "${ladder[@]}" --encoder "$encoder" ||
      echo "transcode: $1 failed with status $?" >&2
    sleep 1
  done
}

for name in "${names[@]}"; do
  transcode_stream "$name" &
  pids+=("$!")
  echo "transcode: $name -> $name/transcode.hang"
done

wait

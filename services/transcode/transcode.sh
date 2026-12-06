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
#   MOQ_BIN            moq CLI built with transcode        default .tools/bin/moq
#   TRANSCODE_METRICS_DIR  node-exporter's textfile collector directory; each
#                      stream's Prometheus metrics go in a .prom file there
#                                                          default none
#   RELAY_SIGNING_KEY  the relay's signing key, if it needs tokens; each
#                      transcoder then gets one that may only read its stream
#                      and publish <name>/transcode.hang
#   RELAY_PUBLISH_TTL  lifetime of those tokens, signed anew at each start
#                                                          default 720h
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
relay_url="${RELAY_URL:-http://127.0.0.1:4480}"
encoder="${TRANSCODE_ENCODER:-auto}"
moq="${MOQ_BIN:-$root/.tools/bin/moq}"
# Newer builds of the CLI reject MOQ_ variables they do not know.
unset MOQ_BIN
metrics_dir="${TRANSCODE_METRICS_DIR:-}"
signing_key="${RELAY_SIGNING_KEY:-}"
publish_ttl="${RELAY_PUBLISH_TTL:-720h}"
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
  echo "transcode: $moq has no transcode command; run scripts/install-moq.sh" >&2
  exit 1
}

# metrics_file <name>: where a stream's metrics go.
metrics_file() { echo "$metrics_dir/switchtv_transcode_${1//[^A-Za-z0-9_.-]/_}.prom"; }

# write_metrics <name> <up> <starts> <failures>: replace the stream's metrics
# file in one rename, so node-exporter never reads half of it.
write_metrics() {
  [[ -n "$metrics_dir" ]] || return 0
  local file label
  file="$(metrics_file "$1")"
  label="${1//\\/\\\\}"
  label="${label//\"/\\\"}"
  printf '%s\n' \
    '# HELP switchtv_transcode_up Whether moq transcode is running for the stream.' \
    '# TYPE switchtv_transcode_up gauge' \
    "switchtv_transcode_up{broadcast=\"$label\"} $2" \
    '# HELP switchtv_transcode_starts_total Times moq transcode started for the stream since transcode.sh started.' \
    '# TYPE switchtv_transcode_starts_total counter' \
    "switchtv_transcode_starts_total{broadcast=\"$label\"} $3" \
    '# HELP switchtv_transcode_failures_total Times moq transcode exited with an error.' \
    '# TYPE switchtv_transcode_failures_total counter' \
    "switchtv_transcode_failures_total{broadcast=\"$label\"} $4" >"$file.$BASHPID"
  mv "$file.$BASHPID" "$file"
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
  # Stopped streams leave no metrics behind, rather than stale ones.
  if [[ -n "$metrics_dir" ]]; then
    for name in "${names[@]}"; do
      rm -f "$(metrics_file "$name")"
    done
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# transcode_stream <name>: serve one stream's ladder, again after every exit.
transcode_stream() {
  local starts=0 failures=0 status token
  while true; do
    starts=$((starts + 1))
    write_metrics "$1" 1 "$starts" "$failures"
    # QUIC only: a dial that fails (relay not up yet) otherwise falls back to
    # WebSocket, and moving back to QUIC later cuts off whoever is watching a rung.
    status=0
    # A token in the environment stays out of the process list.
    token=()
    if [[ -n "$signing_key" ]]; then
      token=("MOQ_CONNECT_TOKEN=$("$moq" auth sign --key "$signing_key" \
        --subscribe "$1" --publish "$1/transcode.hang" --ttl "$publish_ttl")")
    fi
    env "${token[@]}" "$moq" --connect "$relay_url" --connect-websocket-enabled=false --broadcast "$1" \
      transcode "${ladder[@]}" --encoder "$encoder" || status=$?
    if ((status)); then
      failures=$((failures + 1))
      echo "transcode: $1 failed with status $status" >&2
    fi
    write_metrics "$1" 0 "$starts" "$failures"
    sleep 1
  done
}

for name in "${names[@]}"; do
  transcode_stream "$name" &
  pids+=("$!")
  echo "transcode: $name -> $name/transcode.hang"
done

wait

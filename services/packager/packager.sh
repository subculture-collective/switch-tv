#!/usr/bin/env bash
# The LL-HLS packager (spike S3): builds services/packager and runs it with the
# pinned moq and MediaMTX. Stops on Ctrl-C. Details: README.md here.
#
# Usage: packager.sh [broadcast[:source-only] ...]   default live.hang
# A source-only stream gets no ladder from the transcoder.
#
# Environment (all optional):
#   RELAY_URL          relay to read from                default http://127.0.0.1:4480
#   RELAY_SIGNING_KEY  the relay's signing key, if it needs tokens; the packager
#                      then gets one that may only subscribe to its streams
#   RELAY_SUBSCRIBE_TTL  lifetime of that token          default 720h
#   HLS_LISTEN         address that serves the HLS       default 127.0.0.1:4470
#   MEDIAMTX_HLS_PORT  MediaMTX's HLS port, loopback     default 4471
#   MEDIAMTX_SRT_PORT  MediaMTX's SRT port, UDP loopback default 4472
#   MEDIAMTX_METRICS_ADDR  address that serves MediaMTX's Prometheus metrics
#                      at /metrics, such as 127.0.0.1:9104  default none
#   MOQ_BIN            moq CLI binary                    default .tools/bin/moq
#   MEDIAMTX_BIN       MediaMTX binary                   default .tools/bin/mediamtx
#   PACKAGER_BIN       a built switch-tv-packager; unset builds one
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
export MOQ_BIN="${MOQ_BIN:-$root/.tools/bin/moq}"
export MEDIAMTX_BIN="${MEDIAMTX_BIN:-$root/.tools/bin/mediamtx}"
# MediaMTX reads MTX_* variables over its settings, and inherits these.
if [[ -n "${MEDIAMTX_METRICS_ADDR:-}" ]]; then
  export MTX_METRICS=yes MTX_METRICSADDRESS="$MEDIAMTX_METRICS_ADDR"
fi

packager="${PACKAGER_BIN:-}"
unset PACKAGER_BIN
if [[ -z "$packager" ]]; then
  (cd "$root/services" && cargo build --release --locked --quiet -p switch-tv-packager)
  packager="${CARGO_TARGET_DIR:-$root/services/target}/release/switch-tv-packager"
fi
if [[ -n "${RELAY_SIGNING_KEY:-}" ]]; then
  scopes=()
  for stream in "${@:-live.hang}"; do
    scopes+=(--subscribe "${stream%:source-only}")
  done
  # In the environment, out of the process list. Every moq the packager runs
  # inherits it, so restart the packager before it expires.
  MOQ_CONNECT_TOKEN="$(env -u MOQ_BIN "$MOQ_BIN" auth sign --key "$RELAY_SIGNING_KEY" \
    "${scopes[@]}" --ttl "${RELAY_SUBSCRIBE_TTL:-720h}")"
  export MOQ_CONNECT_TOKEN
fi
# exec, so that a signal reaches the packager, which stops its children.
exec "$packager" "$@"

#!/usr/bin/env bash
# The recorder: builds services/recorder and runs it with the pinned moq. Records
# every rendition of the named streams to an S3-compatible bucket. Stops on
# Ctrl-C after uploading what it holds. Details: README.md here.
#
# Usage: recorder.sh [broadcast[:source-only] ...]   default live.hang
# A source-only stream gets no ladder from the transcoder.
#
# Environment (the store's four are required; /etc/switch-tv/recorder/r2.env on
# Kvant holds them for R2):
#   RECORD_S3_ENDPOINT     https://<account>.r2.cloudflarestorage.com, no bucket
#   RECORD_S3_BUCKET       bucket
#   AWS_ACCESS_KEY_ID      access key ID
#   AWS_SECRET_ACCESS_KEY  secret access key
#   RECORD_S3_REGION   signing region                    default auto (R2's)
#   RECORD_PREFIX      key prefix for every recording    default none
#   RECORD_SEGMENT     segment length; cuts wait for a keyframe  default 4s
#   RELAY_URL          relay to read from                default http://127.0.0.1:4480
#   RELAY_SIGNING_KEY  the relay's signing key, if it needs tokens; the recorder
#                      then gets one that may only subscribe to its streams
#   RELAY_SUBSCRIBE_TTL  lifetime of that token          default 720h
#   MOQ_BIN            moq CLI binary                    default .tools/bin/moq
#   RECORDER_BIN       a built switch-tv-recorder; unset builds one
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
export MOQ_BIN="${MOQ_BIN:-$root/.tools/bin/moq}"

recorder="${RECORDER_BIN:-}"
unset RECORDER_BIN
if [[ -z "$recorder" ]]; then
  (cd "$root/services" && cargo build --release --locked --quiet -p switch-tv-recorder)
  recorder="${CARGO_TARGET_DIR:-$root/services/target}/release/switch-tv-recorder"
fi
if [[ -n "${RELAY_SIGNING_KEY:-}" ]]; then
  scopes=()
  for stream in "${@:-live.hang}"; do
    scopes+=(--subscribe "${stream%:source-only}")
  done
  # In the environment, out of the process list. Every moq the recorder runs
  # inherits it, so restart the recorder before it expires.
  MOQ_CONNECT_TOKEN="$(env -u MOQ_BIN "$MOQ_BIN" auth sign --key "$RELAY_SIGNING_KEY" \
    "${scopes[@]}" --ttl "${RELAY_SUBSCRIBE_TTL:-720h}")"
  export MOQ_CONNECT_TOKEN
fi
# exec, so that a signal reaches the recorder, which uploads what it holds.
exec "$recorder" "$@"

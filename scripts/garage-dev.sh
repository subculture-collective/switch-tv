#!/usr/bin/env bash
# A throwaway single-node Garage on 127.0.0.1, as an S3-compatible store for the
# browser tests (web/e2e/vod.spec.ts). Its data lives in a temporary directory
# that goes when it stops. scripts/install-garage.sh downloads the binary.
#
# Environment:
#   GARAGE_S3_PORT  S3 API port; Garage's RPC takes the next one   required
#   GARAGE_DEFAULT_BUCKET, GARAGE_DEFAULT_ACCESS_KEY, GARAGE_DEFAULT_SECRET_KEY
#                   the bucket and its key, made at start          required
#   GARAGE_REGION   S3 signing region                              default garage
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
port="${GARAGE_S3_PORT:?set GARAGE_S3_PORT}"
: "${GARAGE_DEFAULT_BUCKET:?}" "${GARAGE_DEFAULT_ACCESS_KEY:?}" "${GARAGE_DEFAULT_SECRET_KEY:?}"
dir="$(mktemp -d "${TMPDIR:-/tmp}/switch-tv-garage-XXXXXX")"

pid=""
cleanup() {
  trap - EXIT INT TERM HUP
  [[ -n "$pid" ]] && kill -TERM "$pid" 2>/dev/null && wait "$pid" 2>/dev/null
  rm -rf "$dir"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

umask 077
cat >"$dir/garage.toml" <<EOF
metadata_dir = "$dir/meta"
data_dir = "$dir/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:$((port + 1))"
rpc_public_addr = "127.0.0.1:$((port + 1))"
rpc_secret = "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
[s3_api]
s3_region = "${GARAGE_REGION:-garage}"
api_bind_addr = "127.0.0.1:$port"
EOF

RUST_LOG=warn "$root/.tools/bin/garage" -c "$dir/garage.toml" server --single-node --default-bucket &
pid=$!
wait "$pid"

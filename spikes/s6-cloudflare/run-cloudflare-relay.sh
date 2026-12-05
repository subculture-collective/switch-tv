#!/usr/bin/env bash
# Spike S6: builds Cloudflare's open-source draft-18 relay and runs it on loopback,
# so the failures seen on Cloudflare's hosts can be reproduced and rechecked.
#
# Needs git, Rust through rustup and openssl. The build takes several minutes; on
# Kvant run this under `systemd-run --user --scope -p Slice=batch.slice`.
# Environment: CF_RELAY_PORT (default 4720), CF_RELAY_REV.
#
# Then, from another shell:
#   CERT_SHA256=$(cat .tools/cf-relay/sha256) \
#     spikes/s6-cloudflare/joins.sh https://127.0.0.1:4720 --connect-tls-insecure
set -euo pipefail

rev="${CF_RELAY_REV:-14f2eb11da41355d6d8753a6551d912895da4475}" # draft-18-dev on 2026-12-05
port="${CF_RELAY_PORT:-4720}"
tools="$(cd "$(dirname "$0")/../.." && pwd)/.tools"
src="$tools/src/cf-moq-rs"
run="$tools/cf-relay"

if [[ "$(git -C "$src" rev-parse HEAD 2>/dev/null)" != "$rev" ]]; then
  rm -rf "$src"
  git init --quiet "$src"
  git -C "$src" fetch --quiet --depth 1 https://github.com/cloudflare/moq-rs "$rev"
  git -C "$src" -c advice.detachedHead=false checkout --quiet FETCH_HEAD
fi
cargo build --release --locked --manifest-path "$src/Cargo.toml" --target-dir "$src/target" \
  -p moq-relay-ietf

mkdir -p "$run"
# WebTransport pins a certificate by hash only if it is ECDSA and lasts 14 days at most.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 10 \
  -keyout "$run/key.pem" -out "$run/cert.pem" -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost,IP:127.0.0.1 2>/dev/null
openssl x509 -in "$run/cert.pem" -outform der | sha256sum | cut -d' ' -f1 >"$run/sha256"

RUST_LOG="${RUST_LOG:-info}" exec "$src/target/release/moq-relay-ietf" --bind "127.0.0.1:$port" \
  --tls-cert "$run/cert.pem" --tls-key "$run/key.pem" --tls-root "$run/cert.pem" \
  --coordinator-file "$run/coordinator.json" --dev

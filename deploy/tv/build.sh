#!/usr/bin/env bash
# Builds everything deploy/tv/install.sh installs, as an ordinary user, into the
# checkout: the pinned moq, nats-server, Centrifugo and MediaMTX, the Go and Rust
# services, the probe's viewer, the web app and the mixer's Chromium. Run from the
# repository root on Kvant, in batch.slice:
#
#   systemd-run --user --scope -p Slice=batch.slice deploy/tv/build.sh
#
# Needs Go, Rust through rustup, Node 26 and ffmpeg. Later runs rebuild only
# what changed.
#
# Environment (optional):
#   TV_ORIGIN     the web app's public origin       default https://zaal.subcult.tv
#   TV_BROADCAST  what the watch page plays without ?broadcast=  default probe.hang
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
origin="${TV_ORIGIN:-https://zaal.subcult.tv}"
cd "$root"

scripts/install-moq.sh
scripts/install-chat.sh
scripts/install-mediamtx.sh
(
  cd control
  go build -o ../.tools/bin/controld ./cmd/controld
  go build -o ../.tools/bin/ingestd ./cmd/ingestd
  go build -o ../.tools/bin/chatd ./chat/cmd/chatd
)
(cd services && cargo build --release --locked -p switch-tv-packager -p switch-tv-recorder)
(cd tools/load/viewer && cargo build --release --locked)

# The watch page asks controld for relay tokens and the LL-HLS URL (/api/session),
# and chat connects to the gateway on the same origin.
(
  cd web
  npm ci
  rm -rf dist
  VITE_SESSION_URL=/api/session \
    VITE_CHAT_URL="${origin/#http/ws}/connection/websocket" \
    VITE_BROADCAST="${TV_BROADCAST:-probe.hang}" \
    npx --no-install vite build
  # The mixer's Chromium, in the checkout so install.sh can copy it.
  PLAYWRIGHT_BROWSERS_PATH="$root/.tools/playwright" npx --no-install playwright install chromium
)
echo "build: done; now sudo deploy/tv/install.sh"

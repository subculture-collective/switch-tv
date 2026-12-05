#!/usr/bin/env bash
# Installs or upgrades the probe. Run from the repository root, or from a copy of
# these files in the same places (deploy/monitoring/README.md has the steps):
#
#   sudo deploy/probe/install.sh stream                    # Kvant, beside the relay
#   sudo NODE="$(mise which node)" deploy/probe/install.sh probe   # each probe host
#
# stream installs the test stream and its LL-HLS, and signs the tokens, with the
# relay's key, for them and for the probes. probe installs the probe itself, and
# needs the token in /etc/switch-tv/probe-token.env. Both are idempotent.
#
# Environment (optional):
#   NODE    a Node 26 binary to copy for the probe              required by probe
#   LISTEN  the probe's metrics address, HOST:PORT   default <tailnet IPv4>:9107
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/deploy/probe"
lib=/usr/local/lib/switch-tv/probe
bin=/usr/local/lib/switch-tv/bin
etc=/etc/switch-tv
broadcast=probe.hang
ttl=8760h

fail() {
  echo "install.sh: $*" >&2
  exit 1
}
need() {
  for path in "$@"; do
    [[ -e "$path" ]] || fail "$path is missing; see deploy/monitoring/README.md"
  done
}
unit() {
  install -m 644 "$here/$1" "/etc/systemd/system/$1"
}

stream() {
  local key="$etc/relay-auth/signing.jwk"
  local packager="$root/services/target/release/switch-tv-packager"
  need "$bin/moq" "$key" "$packager" "$root/.tools/bin/mediamtx" /usr/bin/ffmpeg

  install -d -m 755 "$lib/scripts" "$bin" "$etc"
  install -m 755 "$packager" "$bin/switch-tv-packager"
  install -m 755 "$root/.tools/bin/mediamtx" "$bin/mediamtx"
  install -m 755 "$root/scripts/publish-test-pattern.sh" "$lib/scripts/publish-test-pattern.sh"

  # Signed anew on every run, so a rerun renews them. Root-only: systemd reads them.
  local file variable scope token
  while read -r file variable scope; do
    token="$("$bin/moq" auth sign --key "$key" "--$scope" "$broadcast" --ttl "$ttl")"
    (umask 077 && printf '%s=%s\n' "$variable" "$token" >"$etc/$file")
    chmod 600 "$etc/$file"
  done <<TOKENS
probe-stream.env MOQ_CONNECT_TOKEN publish
probe-packager.env MOQ_CONNECT_TOKEN subscribe
probe-token.env PROBE_TOKEN subscribe
TOKENS

  unit switch-tv-probe-stream.service
  unit switch-tv-probe-packager.service
  systemctl daemon-reload
  systemctl enable switch-tv-probe-stream.service switch-tv-probe-packager.service
  systemctl restart switch-tv-probe-stream.service switch-tv-probe-packager.service
  systemctl --no-pager --lines=0 status switch-tv-probe-stream.service switch-tv-probe-packager.service
}

probe() {
  local node="${NODE:-}" listen="${LISTEN:-}"
  local viewer="$root/tools/load/viewer/target/release/switch-tv-load-viewer"
  [[ -n "$node" ]] || fail 'set NODE to a Node 26 binary, such as NODE="$(mise which node)"'
  need "$node" "$viewer" "$etc/probe-token.env"
  [[ "$("$node" --version)" == v26.* ]] || fail "$node is not Node 26"
  if [[ -z "$listen" ]]; then
    listen="$(tailscale ip -4 | head -n 1):9107"
  fi

  install -d -m 755 "$lib/bin" "$lib/deploy/probe" "$lib/tools/load" "$etc"
  # Copies, so that a later rebuild or upgrade does not change the service.
  install -m 755 "$node" "$lib/bin/node"
  install -m 755 "$viewer" "$lib/bin/switch-tv-load-viewer"
  install -m 644 "$here/probe.mjs" "$lib/deploy/probe/probe.mjs"
  install -m 644 "$root/tools/load/hls-viewers.mjs" "$lib/tools/load/hls-viewers.mjs"
  printf 'PROBE_LISTEN=%s\n' "$listen" >"$etc/probe.env"
  chmod 644 "$etc/probe.env"
  chmod 600 "$etc/probe-token.env"

  unit switch-tv-probe.service
  systemctl daemon-reload
  systemctl enable switch-tv-probe.service
  systemctl restart switch-tv-probe.service
  systemctl --no-pager --lines=0 status switch-tv-probe.service
  echo "install.sh: metrics at http://$listen/metrics"
}

[[ $EUID -eq 0 ]] || fail "run with sudo"
case "${1:-}" in
  stream) stream ;;
  probe) probe ;;
  *) fail "usage: install.sh stream|probe" ;;
esac

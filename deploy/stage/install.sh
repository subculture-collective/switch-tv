#!/usr/bin/env bash
# Installs or upgrades the Stage tier's LiveKit server on Kvant. Run from the
# repository root after scripts/install-livekit.sh has downloaded the binary:
#
#   sudo deploy/stage/install.sh
#
# Idempotent. Makes the API key and secret on first run, installs the binary,
# config and unit, and (re)starts the service. Firewall, Caddy and the control
# plane's settings are in README.md.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/deploy/stage"
lib=/usr/local/lib/switch-tv/bin
etc=/etc/switch-tv/stage

[[ $EUID -eq 0 ]] || { echo "install.sh: run with sudo" >&2; exit 1; }
[[ -x "$root/.tools/bin/livekit-server" ]] ||
  { echo "install.sh: run scripts/install-livekit.sh first" >&2; exit 1; }

install -d -m 755 "$lib" /etc/switch-tv "$etc"

# Binary: copy, so a later download in the checkout does not change the service.
install -m 755 "$root/.tools/bin/livekit-server" "$lib/livekit-server"
install -m 644 "$here/livekit.yaml" "$etc/livekit.yaml"

# API key `switch-tv` and its secret, root-only. The control plane signs join
# tokens with the same secret (README.md); it is never printed.
if [[ ! -s "$etc/keys.yaml" ]]; then
  install -m 600 /dev/null "$etc/keys.yaml"
  printf 'switch-tv: %s\n' "$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" >"$etc/keys.yaml"
fi
chown root:root "$etc/keys.yaml"
chmod 600 "$etc/keys.yaml"

install -m 644 "$here/switch-tv-stage.service" /etc/systemd/system/switch-tv-stage.service
systemctl daemon-reload
systemctl enable switch-tv-stage.service
systemctl restart switch-tv-stage.service
systemctl --no-pager --lines=0 status switch-tv-stage.service

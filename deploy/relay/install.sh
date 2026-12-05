#!/usr/bin/env bash
# Installs or upgrades the managed relay on Kvant. Run from the repository root
# after scripts/install-moq.sh has built .tools/bin:
#
#   sudo deploy/relay/install.sh
#
# Idempotent. Creates the switch-relay user, a token signing key on first run,
# installs the binaries, config and units, obtains the certificate if missing,
# and (re)starts the services. Firewall, Caddy and DNS steps are in README.md.
set -euo pipefail

lego_version=5.7.0
lego_sha=ffc7f0d75810a70affffb10fc20a8db4d6dd4917f8f88cda9b54fb08c82a1967

root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/deploy/relay"
lib=/usr/local/lib/switch-tv/bin

[[ $EUID -eq 0 ]] || { echo "install.sh: run with sudo" >&2; exit 1; }
[[ -x "$root/.tools/bin/moq-relay" && -x "$root/.tools/bin/moq" ]] ||
  { echo "install.sh: run scripts/install-moq.sh first" >&2; exit 1; }

id switch-relay >/dev/null 2>&1 ||
  useradd --system --no-create-home --home-dir /var/lib/switch-tv --shell /usr/sbin/nologin switch-relay

install -d -m 755 "$lib" /etc/switch-tv
install -d -m 750 -o root -g switch-relay /etc/switch-tv/relay-auth
install -d -m 750 -o switch-relay -g switch-relay /var/lib/switch-tv /var/lib/switch-tv/acme

# Binaries: copy, so a later rebuild in the checkout does not change the service.
install -m 755 "$root/.tools/bin/moq-relay" "$lib/moq-relay"
install -m 755 "$root/.tools/bin/moq" "$lib/moq"
if [[ ! -x "$lib/lego" || "$("$lib/lego" --version)" != *"$lego_version"* ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL -o "$tmp/lego.tar.gz" \
    "https://github.com/go-acme/lego/releases/download/v$lego_version/lego_v${lego_version}_linux_amd64.tar.gz"
  echo "$lego_sha  $tmp/lego.tar.gz" | sha256sum -c --quiet
  tar -xzf "$tmp/lego.tar.gz" -C "$tmp" lego
  install -m 755 "$tmp/lego" "$lib/lego"
fi

# Signing key for every relay token: publishers' and, through the control
# plane's session endpoint, viewers'. The private half stays root-only; the auth
# server reads the public half. Sign a publisher token with:
#   sudo /usr/local/lib/switch-tv/bin/moq auth sign --key /etc/switch-tv/relay-auth/signing.jwk --publish <prefix> --ttl 720h
if [[ ! -f /etc/switch-tv/relay-auth/signing.jwk ]]; then
  "$lib/moq" auth generate --algorithm EdDSA \
    --out /etc/switch-tv/relay-auth/signing.jwk --public /etc/switch-tv/relay-auth/public.jwk
fi
chown root:root /etc/switch-tv/relay-auth/signing.jwk
chmod 600 /etc/switch-tv/relay-auth/signing.jwk
chown root:switch-relay /etc/switch-tv/relay-auth/public.jwk
chmod 640 /etc/switch-tv/relay-auth/public.jwk

install -m 644 "$here/relay.toml" /etc/switch-tv/relay.toml
for unit in switch-tv-relay.service switch-tv-relay-auth.service \
  switch-tv-relay-cert.service switch-tv-relay-cert.timer; do
  install -m 644 "$here/$unit" "/etc/systemd/system/$unit"
done

# 8 MiB UDP buffers, as moq-relay asks for.
printf 'net.core.rmem_max = 8388608\nnet.core.wmem_max = 8388608\n' >/etc/sysctl.d/60-moq.conf
sysctl -q --load /etc/sysctl.d/60-moq.conf

systemctl daemon-reload
if [[ ! -f /var/lib/switch-tv/acme/certificates/relay.subcult.tv.crt ]]; then
  systemctl start switch-tv-relay-cert.service
fi
systemctl enable --now switch-tv-relay-cert.timer switch-tv-relay-auth.service
systemctl enable switch-tv-relay.service
systemctl restart switch-tv-relay-auth.service switch-tv-relay.service
systemctl --no-pager --lines=0 status switch-tv-relay.service switch-tv-relay-auth.service

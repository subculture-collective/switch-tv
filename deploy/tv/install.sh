#!/usr/bin/env bash
# Installs or upgrades the phase 2 stack on Kvant, beside the relay and LiveKit
# that deploy/relay and deploy/stage installed: the web app behind a local Caddy,
# controld and its Postgres, chat, ingest, the transcoder, the LL-HLS packager,
# the recorder, the Stage mixer and the probe. Run from the repository root after
# deploy/tv/build.sh:
#
#   sudo NODE="$(mise which node)" STREAMERS="alice" deploy/tv/install.sh
#
# Idempotent. Makes the secrets on first run, in /etc/switch-tv (root, 600), and
# never prints them. README.md here lists every part, the checks and the rollback.
#
# Environment:
#   NODE       a Node 26 binary, for the mixer and the probe       required
#   STREAMERS  display names, lower case, of the streamers who may go live,
#              up to 5, separated by spaces. Each gets the ingest ports in
#              README.md. Required the first time; later runs keep the list
#              in /etc/switch-tv/streams.env unless it is given again.
set -euo pipefail

caddy_version=2.11.9
caddy_sha=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb
tailnet=100.89.86.53
dozor=100.122.18.109

root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/deploy/tv"
tools="$root/.tools/bin"
lib=/usr/local/lib/switch-tv
bin="$lib/bin"
etc=/etc/switch-tv
signing_key="$etc/relay-auth/signing.jwk"

fail() {
  echo "install.sh: $*" >&2
  exit 1
}
need() {
  for path in "$@"; do
    [[ -e "$path" ]] || fail "$path is missing; run deploy/tv/build.sh first (README.md)"
  done
}

[[ $EUID -eq 0 ]] || fail "run with sudo"
node="${NODE:-}"
[[ -n "$node" ]] || fail 'set NODE to a Node 26 binary, such as NODE="$(mise which node)"'
[[ "$("$node" --version)" == v26.* ]] || fail "$node is not Node 26"
need "$tools/moq" "$tools/controld" "$tools/ingestd" "$tools/chatd" "$tools/nats-server" \
  "$tools/centrifugo" "$tools/mediamtx" "$root/services/target/release/switch-tv-packager" \
  "$root/services/target/release/switch-tv-recorder" "$root/web/dist/index.html" \
  "$root/web/dist/compositor.html" "$root/.tools/playwright" \
  "$root/web/node_modules/@playwright/test"
# What the relay, LiveKit and the owner already put on the host.
need "$signing_key" "$etc/stage/keys.yaml" "$etc/recorder/r2.env"

# --- Streams: each streamer gets ten ports from 4710, of which four are used.
streams_env="$etc/streams.env"
install -d -m 755 "$etc"
if [[ -n "${STREAMERS:-}" ]]; then
  ingest="" names="" mix="" i=0
  for name in $STREAMERS; do
    [[ "$name" =~ ^[a-z0-9_]{3,25}$ ]] || fail "'$name' is not a lower-case display name"
    ((i < 5)) || fail "at most 5 streamers; the firewall rules cover 5"
    base=$((4710 + 10 * i))
    ingest+="$name.hang:$base:$((base + 1)):$((base + 2)):$((base + 3)) "
    names+="$name.hang "
    mix+="$name.hang:$((base + 3)) "
    i=$((i + 1))
  done
  cat >"$streams_env" <<EOF
# Written by deploy/tv/install.sh from STREAMERS="$STREAMERS". Rerun it to change.
# <name>.hang:<srt-port>:<whip-port>:<rtmp-port>:<mix-port> (services/ingest)
INGEST_STREAMS="${ingest% }"
TRANSCODE_STREAMS="${names% }"
# The probe's test pattern too, so the default watch page has an LL-HLS fallback.
HLS_STREAMS="${names}probe.hang:source-only"
RECORD_STREAMS="${names% }"
MIX_STREAMS="${mix% }"
EOF
  chmod 644 "$streams_env"
fi
[[ -f "$streams_env" ]] || fail "set STREAMERS the first time"

# --- Users. controld's user is also its Postgres role (peer authentication), and
# the transcoder's writes node-exporter's textfile directory.
id switchtv >/dev/null 2>&1 ||
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin switchtv
if [[ -d /var/lib/node-exporter-textfile ]]; then
  setfacl -m u:switchtv:rwx /var/lib/node-exporter-textfile
fi

# --- Binaries and files: copies, so a later build in the checkout changes nothing.
install -d -m 755 "$bin" "$lib/services/ingest" "$lib/services/transcode" \
  "$lib/services/packager" "$lib/services/recorder" "$lib/services/mixer" "$lib/web"
# moq is shared with the relay's auth server; replace it only when it differs.
cmp -s "$tools/moq" "$bin/moq" || install -m 755 "$tools/moq" "$bin/moq"
for file in controld ingestd chatd nats-server centrifugo mediamtx; do
  install -m 755 "$tools/$file" "$bin/$file"
done
install -m 755 "$root/services/target/release/switch-tv-packager" "$bin/switch-tv-packager"
install -m 755 "$root/services/target/release/switch-tv-recorder" "$bin/switch-tv-recorder"
install -m 755 "$node" "$bin/node"
for script in ingest/ingest.sh transcode/transcode.sh packager/packager.sh recorder/recorder.sh; do
  install -m 755 "$root/services/$script" "$lib/services/$script"
done
install -m 644 "$root/services/mixer/mixer.mjs" "$lib/services/mixer/mixer.mjs"
install -m 755 "$here/backup.sh" "$lib/backup.sh"

# The web app, and the Playwright modules and Chromium the mixer loads from
# ../../web/ beside it.
rm -rf "$lib/web.new"
install -d -m 755 "$lib/web.new/node_modules"
cp -a "$root/web/dist" "$lib/web.new/dist"
# The product site and docs, which the web front serves at / (front.Caddyfile).
cp -a "$root/site" "$lib/web.new/site"
rm -f "$lib/web.new/site/README.md"
install -m 644 "$root/web/package.json" "$lib/web.new/package.json"
for module in @playwright playwright playwright-core; do
  cp -a "$root/web/node_modules/$module" "$lib/web.new/node_modules/"
done
rm -rf "$lib/web.old"
[[ -d "$lib/web" ]] && mv "$lib/web" "$lib/web.old"
mv "$lib/web.new" "$lib/web"
rm -rf "$lib/web.old"
rm -rf "$lib/playwright"
cp -a "$root/.tools/playwright" "$lib/playwright"
chown -R root:root "$lib/web" "$lib/playwright"
chmod -R a+rX "$lib/web" "$lib/playwright"

if [[ ! -x "$bin/caddy" || "$("$bin/caddy" version)" != "v$caddy_version"* ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/caddy.tar.gz" \
    "https://github.com/caddyserver/caddy/releases/download/v$caddy_version/caddy_${caddy_version}_linux_amd64.tar.gz"
  echo "$caddy_sha  $tmp/caddy.tar.gz" | sha256sum --check --quiet
  tar -xzf "$tmp/caddy.tar.gz" -C "$tmp" caddy
  install -m 755 "$tmp/caddy" "$bin/caddy"
fi

# --- Postgres 17 from Debian, on the Unix socket and, for Grafana on Dozor, the
# tailnet address.
if ! dpkg -s postgresql-17 >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql-17
fi
pg_conf=/etc/postgresql/17/main
pg_changed=0
if ! cmp -s "$here/postgresql.conf" "$pg_conf/conf.d/switch-tv.conf"; then
  install -m 644 "$here/postgresql.conf" "$pg_conf/conf.d/switch-tv.conf"
  pg_changed=1
fi
hba_line="host  switchtv  switchtv_grafana  $dozor/32  scram-sha-256"
if ! grep -qxF "$hba_line" "$pg_conf/pg_hba.conf"; then
  printf '# switch-tv QoE dashboard on Dozor (deploy/tv)\n%s\n' "$hba_line" >>"$pg_conf/pg_hba.conf"
  pg_changed=1
fi
systemctl enable --now postgresql.service
((pg_changed)) && systemctl restart postgresql.service
psql_admin() { runuser -u postgres -- psql -v ON_ERROR_STOP=1 -qtA "$@"; }
for _ in $(seq 30); do psql_admin -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
[[ "$(psql_admin -c "SELECT 1 FROM pg_roles WHERE rolname = 'switchtv'")" == 1 ]] ||
  psql_admin -c 'CREATE ROLE switchtv LOGIN'
[[ "$(psql_admin -c "SELECT 1 FROM pg_database WHERE datname = 'switchtv'")" == 1 ]] ||
  psql_admin -c 'CREATE DATABASE switchtv OWNER switchtv'

# --- Secrets, made once. Values never reach the command line or the log.
secret() {
  [[ -s "$1" ]] || (umask 077 && od -An -tx1 -N32 /dev/urandom | tr -d ' \n' >"$1")
  chown root:root "$1"
  chmod 600 "$1"
}
env_file() {
  (umask 077 && cat >"$1")
  chown root:root "$1"
  chmod 600 "$1"
}
# The chat directory also holds the services' configs; each secret file is 600.
install -d -m 700 "$etc/control"
install -d -m 755 "$etc/chat"
secret "$etc/chat/token-secret"
secret "$etc/control/grafana-db-password"
# Seals two-factor secrets. Made once and kept: a new key stops enrolled authenticator apps.
secret "$etc/control/two-factor-key"
chat_secret="$(<"$etc/chat/token-secret")"
# The directory reads every live broadcast from the relay; signed anew, for a
# year, on every run.
directory_token="$("$bin/moq" auth sign --key "$signing_key" --subscribe "" --ttl 8760h)"
env_file "$etc/control/control.env" <<EOF
CHAT_TOKEN_SECRET=$chat_secret
TWO_FACTOR_KEY=$(<"$etc/control/two-factor-key")
LIVEKIT_API_SECRET=$(cut -d' ' -f2 "$etc/stage/keys.yaml")
DIRECTORY_RELAY_URL=http://10.0.0.50:4460/?jwt=$directory_token
EOF
env_file "$etc/chat/gateway.env" <<<"CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY=$chat_secret"
unset chat_secret directory_token

install -m 644 "$here/nats.conf" "$etc/chat/nats.conf"
install -m 644 "$root/deploy/chat/centrifugo.json" "$etc/chat/centrifugo.json"
install -d -m 755 "$etc/web"
install -m 644 "$here/front.Caddyfile" "$etc/web/Caddyfile"
"$bin/caddy" validate --config "$etc/web/Caddyfile" --adapter caddyfile >/dev/null

# --- Units.
units=(switch-tv-nats.service switch-tv-chat.service switch-tv-chat-gateway.service
  switch-tv-control.service switch-tv-web.service switch-tv-ingest.service
  switch-tv-transcode.service switch-tv-packager.service switch-tv-recorder.service
  switch-tv-mixer.service)
for unit in "${units[@]}" switch-tv-backup.service switch-tv-backup.timer; do
  install -m 644 "$here/$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable "${units[@]}"
systemctl enable --now switch-tv-backup.timer
for unit in "${units[@]}"; do
  systemctl restart "$unit"
  if [[ "$unit" == switch-tv-control.service ]]; then
    for _ in $(seq 60); do curl -fs -o /dev/null http://127.0.0.1:4701/healthz && break; sleep 1; done
    curl -fs -o /dev/null http://127.0.0.1:4701/healthz || fail "controld did not start; journalctl -u $unit"
  fi
done

# --- Grafana's read-only login to the QoE events, once controld made the table.
psql_db() { psql_admin -d switchtv "$@"; }
if [[ "$(psql_db -c "SELECT 1 FROM pg_roles WHERE rolname = 'switchtv_grafana'")" != 1 ]]; then
  psql_db -c 'CREATE ROLE switchtv_grafana LOGIN'
fi
psql_db <<EOF
GRANT CONNECT ON DATABASE switchtv TO switchtv_grafana;
GRANT USAGE ON SCHEMA public TO switchtv_grafana;
GRANT SELECT ON qoe_events TO switchtv_grafana;
ALTER ROLE switchtv_grafana SET default_transaction_read_only = on;
ALTER ROLE switchtv_grafana SET statement_timeout = '30s';
ALTER ROLE switchtv_grafana PASSWORD '$(<"$etc/control/grafana-db-password")';
EOF

# --- The probe's test stream, its LL-HLS and Kvant's probe (deploy/monitoring).
NODE="$node" "$root/deploy/probe/install.sh" stream
NODE="$node" LISTEN="$tailnet:9107" "$root/deploy/probe/install.sh" probe

# --- Firewall: Almaz Caddy reaches the web front; streamers on the LAN reach SRT
# and RTMP; Dozor scrapes metrics and reads the QoE events over the tailnet.
ufw allow proto tcp from 10.0.0.200 to 10.0.0.50 port 4700 comment 'switch-tv web via Almaz Caddy'
ufw allow proto udp from 10.0.0.0/24 to 10.0.0.50 port 4710,4720,4730,4740,4750 comment 'switch-tv SRT ingest (LAN)'
ufw allow proto tcp from 10.0.0.0/24 to 10.0.0.50 port 4712,4722,4732,4742,4752 comment 'switch-tv RTMP ingest (LAN)'
ufw allow in on tailscale0 from "$dozor" to "$tailnet" port 9101:9107 proto tcp comment 'switch-tv metrics from Dozor'
ufw allow in on tailscale0 from "$dozor" to "$tailnet" port 5432 proto tcp comment 'switch-tv QoE from Dozor'

systemctl --no-pager --lines=0 status "${units[@]}" | grep -E '^●|Active:'
echo "install.sh: web front on http://10.0.0.50:4700; install deploy/tv/zaal.Caddyfile on Almaz (README.md)"

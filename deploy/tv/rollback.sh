#!/usr/bin/env bash
# Removes what deploy/tv/install.sh installed on Kvant, and leaves the relay, LiveKit,
# the R2 credentials and the relay's signing key in place. README.md here has the
# steps on Almaz. Run with sudo. Keeps the database and chat history unless
# PURGE=1 is set.
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "rollback.sh: run with sudo" >&2; exit 1; }
lib=/usr/local/lib/switch-tv
etc=/etc/switch-tv
tailnet=100.89.86.53
dozor=100.122.18.109

units=(switch-tv-mixer.service switch-tv-recorder.service switch-tv-packager.service
  switch-tv-transcode.service switch-tv-ingest.service switch-tv-web.service
  switch-tv-control.service switch-tv-chat-gateway.service switch-tv-chat.service
  switch-tv-nats.service switch-tv-probe.service switch-tv-probe-stream.service
  switch-tv-probe-packager.service switch-tv-backup.timer switch-tv-backup.service)
systemctl disable --now "${units[@]}" 2>/dev/null || true
for unit in "${units[@]}"; do rm -f "/etc/systemd/system/$unit"; done
systemctl daemon-reload

ufw delete allow proto tcp from 10.0.0.200 to 10.0.0.50 port 4700 || true
ufw delete allow proto udp from 10.0.0.0/24 to 10.0.0.50 port 4710,4720,4730,4740,4750 || true
ufw delete allow proto tcp from 10.0.0.0/24 to 10.0.0.50 port 4712,4722,4732,4742,4752 || true
ufw delete allow in on tailscale0 from "$dozor" to "$tailnet" port 9107 proto tcp || true
# Dozor's Prometheus and Grafana, from installs before 2026-12-11.
ufw delete allow in on tailscale0 from "$dozor" to "$tailnet" port 9101:9107 proto tcp || true
ufw delete allow in on tailscale0 from "$dozor" to "$tailnet" port 5432 proto tcp || true

rm -f /etc/postgresql/17/main/conf.d/switch-tv.conf
# Grafana's login, from installs before 2026-12-11.
sed -i '/^# switch-tv QoE dashboard on Dozor (deploy\/tv)$/d; /^host  switchtv  switchtv_grafana  /d' \
  /etc/postgresql/17/main/pg_hba.conf 2>/dev/null || true
systemctl restart postgresql.service 2>/dev/null || true
if [[ -d /var/lib/node-exporter-textfile ]]; then
  setfacl -x u:switchtv /var/lib/node-exporter-textfile 2>/dev/null || true
  rm -f /var/lib/node-exporter-textfile/switchtv_transcode_*.prom
fi

for file in controld ingestd chatd nats-server centrifugo mediamtx switch-tv-packager \
  switch-tv-recorder caddy node; do
  rm -f "$lib/bin/$file"
done
rm -rf "$lib/services" "$lib/web" "$lib/playwright" "$lib/probe" "$lib/backup.sh"
rm -rf "$etc/web" "$etc/chat/nats.conf" "$etc/chat/centrifugo.json" "$etc/streams.env" \
  "$etc"/probe-*.env "$etc/probe.env"

if [[ "${PURGE:-}" == 1 ]]; then
  # Accounts, QoE events, clips and chat history, and the secrets.
  runuser -u postgres -- psql -qc 'DROP DATABASE IF EXISTS switchtv' \
    -c 'DROP ROLE IF EXISTS switchtv_grafana' -c 'DROP ROLE IF EXISTS switchtv'
  rm -rf "$etc/control" "$etc/chat" /var/lib/private/switch-tv-nats /var/lib/switch-tv-control \
    /var/lib/private/switch-tv-web /var/lib/private/switch-tv-mixer
  userdel switchtv 2>/dev/null || true
  echo "rollback.sh: Postgres 17 stays installed; apt-get purge postgresql-17 removes it"
fi
echo "rollback.sh: done; on Almaz, remove sites/tv.Caddyfile (README.md)"

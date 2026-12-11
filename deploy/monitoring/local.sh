#!/usr/bin/env bash
# Runs Prometheus and Grafana on loopback with the switch-tv dashboards and
# alerts, to try them on a local stack. Both run as pinned containers on the
# host network and keep nothing: Ctrl-C removes them. See README.md here.
#
# Usage: local.sh COMPONENT=HOST:PORT...
#   such as local.sh relay=127.0.0.1:4640 control=127.0.0.1:4641
# probe=HOST:PORT is a probe (deploy/probe), scraped as job switch-tv-probe with
# the host label "local". Alerts show at Prometheus's /alerts; nothing sends them.
#
# Environment (all optional):
#   PROMETHEUS_PORT  Prometheus on 127.0.0.1                 default 4650
#   GRAFANA_PORT     Grafana on 127.0.0.1, signed in as admin default 4651
#   TEXTFILE_DIR     a transcode.sh TRANSCODE_METRICS_DIR; node-exporter then
#                    serves it on 127.0.0.1:NODE_EXPORTER_PORT  default none
#   NODE_EXPORTER_PORT                                         default 4652
#   QOE_DB           HOST:PORT of a local control plane's Postgres, for the
#                    per-stream QoE dashboard                 default none
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
prometheus_port="${PROMETHEUS_PORT:-4650}"
grafana_port="${GRAFANA_PORT:-4651}"
node_port="${NODE_EXPORTER_PORT:-4652}"
textfile="${TEXTFILE_DIR:-}"
qoe_db="${QOE_DB:-}"

prometheus_image=prom/prometheus:v3.16.0
grafana_image=grafana/grafana:13.3.1
node_image=prom/node-exporter:v1.12.1

(($#)) || {
  echo "usage: local.sh COMPONENT=HOST:PORT..." >&2
  exit 2
}
[[ -z "$qoe_db" || "$qoe_db" =~ ^[A-Za-z0-9.-]+:[0-9]+$ ]] || {
  echo "monitoring: want QOE_DB=HOST:PORT, got '$qoe_db'" >&2
  exit 2
}

work="$(mktemp -d)"
names=()
cleanup() {
  trap - EXIT INT TERM HUP
  ((${#names[@]})) && docker rm -f "${names[@]}" >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# The scrape jobs: switch-tv for the components, switch-tv-probe for probes.
components=()
probes=()
for target in "$@"; do
  [[ "$target" =~ ^([a-z-]+)=([^=]+:[0-9]+)$ ]] || {
    echo "monitoring: want COMPONENT=HOST:PORT, got '$target'" >&2
    exit 2
  }
  if [[ "${BASH_REMATCH[1]}" == probe ]]; then
    probes+=("      - { targets: [\"${BASH_REMATCH[2]}\"], labels: { host: local } }")
  else
    components+=("      - { targets: [\"${BASH_REMATCH[2]}\"], labels: { component: ${BASH_REMATCH[1]} } }")
  fi
done
{
  echo "global: { scrape_interval: 5s, evaluation_interval: 5s }"
  echo "rule_files: [/etc/prometheus/switch-tv-alerts.yml]"
  echo "scrape_configs:"
  if ((${#components[@]})); then
    printf '  - job_name: switch-tv\n    static_configs:\n'
    printf '%s\n' "${components[@]}"
  fi
  if ((${#probes[@]})); then
    printf '  - job_name: switch-tv-probe\n    static_configs:\n'
    printf '%s\n' "${probes[@]}"
  fi
  if [[ -n "$textfile" ]]; then
    echo "  - job_name: node"
    echo "    static_configs: [{ targets: [\"127.0.0.1:$node_port\"] }]"
  fi
} >"$work/prometheus.yml"

mkdir -p "$work/datasources" "$work/dashboards"
cat >"$work/datasources/prometheus.yml" <<YAML
apiVersion: 1
datasources:
  - { name: Prometheus, type: prometheus, uid: prometheus, url: "http://127.0.0.1:$prometheus_port", isDefault: true }
YAML
if [[ -n "$qoe_db" ]]; then
  # The login of the throwaway database `make control` runs.
  cat >>"$work/datasources/prometheus.yml" <<YAML
  - name: QoE
    type: grafana-postgresql-datasource
    uid: qoe
    url: "$qoe_db"
    user: postgres
    jsonData: { database: postgres, sslmode: disable }
    secureJsonData: { password: postgres }
YAML
fi
cat >"$work/dashboards/switch-tv.yml" <<YAML
apiVersion: 1
providers:
  - { name: switch-tv, type: file, options: { path: /var/lib/grafana/switch-tv } }
YAML
chmod -R a+rX "$work"

suffix="$prometheus_port"
run() {
  local name="switch-tv-$1-$suffix"
  shift
  names+=("$name")
  docker run -d --rm --name "$name" --network host --user "$(id -u)" "$@" >/dev/null
}

if [[ -n "$textfile" ]]; then
  run node-exporter -v "$(cd "$textfile" && pwd):/textfile:ro" "$node_image" \
    --web.listen-address="127.0.0.1:$node_port" \
    --collector.disable-defaults --collector.textfile --collector.textfile.directory=/textfile
fi
run prometheus -v "$work/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "$here/switch-tv-alerts.yml:/etc/prometheus/switch-tv-alerts.yml:ro" "$prometheus_image" \
  --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/tmp/prometheus \
  --web.listen-address="127.0.0.1:$prometheus_port"
run grafana \
  -v "$work/datasources:/etc/grafana/provisioning/datasources:ro" \
  -v "$work/dashboards:/etc/grafana/provisioning/dashboards:ro" \
  -v "$here:/var/lib/grafana/switch-tv:ro" \
  -e GF_SERVER_HTTP_ADDR=127.0.0.1 -e GF_SERVER_HTTP_PORT="$grafana_port" \
  -e GF_AUTH_ANONYMOUS_ENABLED=true -e GF_AUTH_ANONYMOUS_ORG_ROLE=Admin \
  -e GF_AUTH_DISABLE_LOGIN_FORM=true -e GF_ANALYTICS_REPORTING_ENABLED=false \
  -e GF_PATHS_DATA=/tmp/grafana "$grafana_image"

echo "monitoring: Prometheus at http://127.0.0.1:$prometheus_port, dashboard at http://127.0.0.1:$grafana_port/d/switch-tv (Ctrl-C stops both)"
[[ -z "$qoe_db" ]] || echo "monitoring: QoE per stream at http://127.0.0.1:$grafana_port/d/switch-tv-qoe"
while docker inspect "${names[@]}" >/dev/null 2>&1; do sleep 2; done
echo "monitoring: a container stopped; removing the rest" >&2
exit 1

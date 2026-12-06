# Monitoring

Issues #28, #65 and #69. Every switch-tv component serves Prometheus metrics,
players' QoE events are stored in Postgres, and probes play a test stream all
day. The homelab's Prometheus, Alertmanager and Grafana run on Dozor; this
directory holds what they need:

| File | What |
|---|---|
| [prometheus-scrape.yml](prometheus-scrape.yml) | The scrape jobs, to add to Dozor's Prometheus |
| [switch-tv-alerts.yml](switch-tv-alerts.yml) | The alerts on the [probes](#probes-and-alerts), for Dozor's Prometheus |
| [switch-tv-alerts.test.yml](switch-tv-alerts.test.yml) | `promtool` tests of those rules |
| [switch-tv-dashboard.json](switch-tv-dashboard.json) | The Grafana dashboard from Prometheus: player QoE, then server health |
| [qoe-dashboard.json](qoe-dashboard.json) | The Grafana dashboard from Postgres: QoE per stream and tier |
| [local.sh](local.sh) | Prometheus with the alerts, and Grafana, on loopback, to try them on a local stack |
| [dashboard.png](dashboard.png) | The first dashboard on a local test stream |
| [qoe-dashboard.png](qoe-dashboard.png) | The second on a load test run |

![The dashboard on a local test stream](dashboard.png)

## What each component serves

Each metrics listener is off until its address is set. Production addresses
are on Kvant's tailnet address, so only the tailnet reaches them, and the
firewall lets only Dozor in.

| Component | Setting | Production address | Metrics |
|---|---|---|---|
| Relay | `[internal] listen` in `relay.toml`; `RELAY_METRICS_ADDR` for `scripts/dev.sh` | `100.89.86.53:9101` | moq-relay's own: refused sessions, accept failures, cache |
| Control plane | `METRICS_ADDR` | `100.89.86.53:9102` | Player QoE: `switchtv_qoe_*` ([control](../../control/README.md#player-qoe)) |
| Ingest gateway | `INGEST_METRICS_ADDR` (`ingestd -metrics`) | `100.89.86.53:9103` | `switchtv_ingest_*`: admissions by stream key outcome, SRT callers, bytes and drops |
| Packager | `MEDIAMTX_METRICS_ADDR` | `100.89.86.53:9104` | MediaMTX's own: HLS muxers and sessions, paths, SRT |
| Chat gateway | `CHAT_GATEWAY_METRICS_ADDR` (Centrifugo's internal port) | `100.89.86.53:9105` | Centrifugo's own: clients, subscriptions, proxy calls |
| Chat service | `CHAT_METRICS_ADDR` | `100.89.86.53:9106` | `switchtv_chat_calls_total` by method and result |
| Transcoder | `TRANSCODE_METRICS_DIR` | node-exporter's textfile directory, `/var/lib/node-exporter-textfile` on Kvant | `switchtv_transcode_up`, `_starts_total`, `_failures_total` per stream |

The Go services also serve Go runtime and process metrics. The `moq import`
listeners behind the ingest gateway and `moq transcode` serve no metrics of their
own; the gateway counts what passes through it, and `transcode.sh` writes a file
per stream for node-exporter's textfile collector, which Dozor already scrapes on
Kvant (`:19100`).

The relay's internal listener also serves `/sessions`, `/nodes` and
`/sessions/revalidate` without authentication. moq-relay allows it on loopback
or a private overlay such as the tailnet; the firewall rule below keeps it to
Dozor. MediaMTX lets any address read its metrics (`services/packager/mediamtx.yml`),
so its listener's address and the firewall decide who can.

## Apply on Dozor and Kvant

Nothing here changes a live host by itself. On Kvant, [deploy/tv](../tv/README.md)
starts every component on the addresses below, installs the probe, adds the
firewall rules of steps 3 and 5 and makes the Grafana login of step 4;
[deploy/relay](../relay/README.md) does step 1. Both sides were applied on
2026-12-06. On Dozor, Grafana loads the dashboards and the PostgreSQL data source
from its provisioning directory instead of an import, and the NUC probe target is
left out until the probe runs there.

On Kvant:

1. Move the relay's internal listener to the tailnet: in
   `/etc/switch-tv/relay.toml` (and `deploy/relay/relay.toml`), set
   `[internal] listen = "100.89.86.53:9101"`, then
   `sudo systemctl restart switch-tv-relay`.
2. Start each other component with its production address from the table, such
   as `METRICS_ADDR=100.89.86.53:9102` for controld, and
   `TRANSCODE_METRICS_DIR=/var/lib/node-exporter-textfile` for the transcoder. The
   user that runs `transcode.sh` must be able to write that directory.
3. Let Dozor scrape them, and nothing else:

   ```sh
   sudo ufw allow in on tailscale0 from 100.122.18.109 to 100.89.86.53 port 9101:9106 proto tcp comment 'switch-tv metrics from Dozor'
   ```

   Rollback: `sudo ufw delete allow in on tailscale0 from 100.122.18.109 to 100.89.86.53 port 9101:9106 proto tcp`.
4. For the per-stream dashboard, give Grafana a login that can only read the QoE
   events, once controld has created the table. Run this as the database's
   superuser, with controld's `DATABASE_URL`:

   ```sh
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
   CREATE ROLE switchtv_grafana LOGIN;
   GRANT SELECT ON qoe_events TO switchtv_grafana;
   ALTER ROLE switchtv_grafana SET default_transaction_read_only = on;
   ALTER ROLE switchtv_grafana SET statement_timeout = '30s';
   SQL
   psql "$DATABASE_URL" -c '\password switchtv_grafana'
   ```

   Keep the password in the homelab's secret store.
5. Let Dozor reach that Postgres. The steps assume it listens on port 5432 and
   `DATABASE_URL` names the database `switchtv`; use the real ones. Add
   `100.89.86.53` to `listen_addresses` in `postgresql.conf`, add this line to
   `pg_hba.conf`, and restart Postgres:

   ```
   host  switchtv  switchtv_grafana  100.122.18.109/32  scram-sha-256
   ```

   ```sh
   sudo ufw allow in on tailscale0 from 100.122.18.109 to 100.89.86.53 port 5432 proto tcp comment 'switch-tv QoE from Dozor'
   ```

   Rollback: delete the firewall rule (`sudo ufw delete allow in on tailscale0
   from 100.122.18.109 to 100.89.86.53 port 5432 proto tcp`), remove the
   `pg_hba.conf` line and the listen address, restart Postgres, then
   `REVOKE SELECT ON qoe_events FROM switchtv_grafana; DROP ROLE switchtv_grafana;`.

On Dozor:

1. Add the job in `prometheus-scrape.yml` under `scrape_configs` and reload
   Prometheus. Check that `up{job="switch-tv"}` is 1 for each component that runs.
2. Import `switch-tv-dashboard.json` into Grafana and choose the Prometheus
   data source when asked. Its UID is `switch-tv`.
3. Add a PostgreSQL data source: host `100.89.86.53:5432`, database `switchtv`,
   user `switchtv_grafana` and its password, TLS off (the tailnet encrypts).
4. Import `qoe-dashboard.json` and pick that source in its **QoE database**
   drop-down. Its UID is `switch-tv-qoe`.

Record both changes with their date in the Kvant and Dozor host notes in Machinum.

## The dashboards

QoE has two sources, and no ClickHouse (section 4.10 of the
[architecture plan](../../docs/architecture-plan.md) suggested it). Prometheus
keeps totals per tier, cheap to graph over weeks. It has no stream names, which
clients choose, and it cannot count distinct viewers or give exact percentiles.
Postgres already stores every event (`qoe_events`), so a second dashboard
queries it directly. How long it keeps them, and their size, is in
[control/README.md](../../control/README.md#retention-and-storage).

### switch-tv: totals and server health

Player QoE, from the control plane's metrics:

- **p95 latency per tier**, over time and over the selected range, with the
  targets as lines: 1 s on live (MoQ), 4 s on fallback (LL-HLS). It is read from
  histogram buckets, so it is only as exact as the bucket edges (0.1 s steps up to
  0.6 s, coarser above). The exact figure is in Postgres; the SQL is in
  [control/README.md](../../control/README.md#player-qoe).
- **Tier share**: the share of viewing time on each tier, from the latency
  readings that playing players send every 5 s.
- **Fallback reasons and rate**: moves to LL-HLS by reason (`unsupported`,
  `timeout`, `error`, `stalls`), and those moves per player that started.
- Startup p95, rebuffers, player errors and the QoE batches the control plane took.

Server health: whether each target is up, ingest bitrate and admissions,
transcoder restarts, relay refusals and cache, LL-HLS muxers and bitrate, chat
clients and calls, and CPU and memory per component.

### switch-tv QoE per stream

![QoE per stream and tier on a load test run](qoe-dashboard.png)

From the stored events, over the picked time range, for all broadcasts or one:

- **Viewers by tier** and **MoQ share of viewers**: the players seen, by the tier
  each was on last. Live is MoQ, fallback is LL-HLS, stage is the front row in
  the Stage room (#89); the per-stream table counts it as **on Stage**.
- **Why viewers fell back**: players per reason, in total, **per stream** beside
  each stream's MoQ share, and as a list of the latest fallbacks.
- **Per stream and tier**: viewers, startup p50 and p95, latency p50, p95 and p99,
  rebuffers, rebuffer ratio and fatal errors.
- Over time, per tier: viewers, latency, startup and rebuffer ratio.

The rebuffer ratio is an estimate: time rebuffering over time rebuffering and
playing, taking each 5 s latency reading as 5 s played. Anyone can post QoE
events, so the broadcast list shows whatever names players sent.
`make check` runs every query of this dashboard against Postgres
([control/qoe/dashboard_test.go](../../control/qoe/dashboard_test.go)).

## Probes and alerts

A probe ([deploy/probe/probe.mjs](../probe/probe.mjs)) plays a test stream,
`probe.hang`, around the clock with the load test's two headless viewers
([tools/load](../../tools/load/README.md#the-viewers)): one on MoQ (tier
`live`) and one on LL-HLS (tier `fallback`). Neither decodes anything. Each
session is replaced after 10 minutes, so joining is probed too, and after 30 s
without media. The probe serves, per tier:

| Metric | What |
|---|---|
| `switchtv_probe_up` | 1 while media came in the last 2 s |
| `switchtv_probe_down_seconds_total` | Time without media, past the first 2 s of each gap |
| `switchtv_probe_latency_seconds` | Histogram: a frame's capture (the first frame of a part on LL-HLS) to the probe having it |
| `switchtv_probe_errors_total` | Failed sessions and requests |
| `switchtv_probe_sessions_total` | Viewer sessions started |

Two hosts run one: Kvant, beside the relay, and NUC, across the LAN. The test
stream and its LL-HLS run on Kvant. Both probes reach the relay and the packager
over the LAN, so they say nothing about the path through Cloudflare, which
carries only the relay's WebSocket fallback.

### The alerts

Each must hold for 5 minutes. Dozor's Alertmanager pushes `severity="critical"`
to ntfy at once and puts everything else in the daily digest.

| Alert | Condition, per host and tier | Severity |
|---|---|---|
| `SwitchTVProbeNotPlaying` | More than 3 s of each minute without media, past the first 2 s of each gap | critical |
| `SwitchTVProbeLatencyHigh` | p95 latency over 0.5 s on `live` or 2 s on `fallback` | warning |
| `SwitchTVProbeErrors` | A session or request failed in every minute | warning |
| `SwitchTVProbeDown` | Prometheus cannot scrape the probe | warning |

The latency limits are not the viewers' targets of 1 s and 4 s: a probe holds no
player buffer. In the [phase 1 exit run](../../docs/phase-1-exit.md#results),
headless viewers' p95 was 101 ms on MoQ and 703 ms on LL-HLS, where browser
players were 332 ms and 2.3 s behind the picture. The test publisher
(`moq import ts`) also puts the catalog clock 39 to 191 ms ahead of the picture
([tools/load](../../tools/load/README.md#the-figures)), so readings run that much
low, and a negative one counts as zero. On NUC the reading also depends on its
clock and Kvant's agreeing, as NTP keeps them.

### Install the probes

These are owner steps; nothing here has been installed. The relay on Kvant must
already run ([deploy/relay](../relay/README.md)).

On Kvant, from a checkout of main (needs `ffmpeg`, Rust and Node 26):

1. Build, then install the test stream, its packager and Kvant's probe:

   ```sh
   scripts/install-moq.sh
   scripts/install-mediamtx.sh
   (cd services && cargo build --release --locked -p switch-tv-packager)
   (cd tools/load/viewer && cargo build --release --locked)
   sudo deploy/probe/install.sh stream
   sudo NODE="$(mise which node)" deploy/probe/install.sh probe
   ```

   `stream` signs three tokens for `probe.hang` with the relay's key, valid for
   a year, in `/etc/switch-tv/probe-*.env`. It installs
   `switch-tv-probe-stream.service` and `switch-tv-probe-packager.service`
   (LL-HLS on `10.0.0.50:4463`, loopback ports 4464 and 4465). The test stream
   costs about 0.2 of a core, nearly all x264.
2. Let NUC read the LL-HLS, and Dozor the probe's metrics:

   ```sh
   sudo ufw allow proto tcp from 10.0.0.56 to 10.0.0.50 port 4463 comment 'switch-tv probe HLS from NUC'
   sudo ufw allow in on tailscale0 from 100.122.18.109 to 100.89.86.53 port 9107 proto tcp comment 'switch-tv probe metrics from Dozor'
   ```

3. Check that both tiers play:
   `curl -s http://100.89.86.53:9107/metrics | grep '^switchtv_probe_up'` shows
   1 twice.
4. Copy the probe and its token to NUC. NUC has the same Debian and
   architecture, so the viewer built on Kvant runs there.

   ```sh
   rsync -aR deploy/probe tools/load/hls-viewers.mjs \
     tools/load/viewer/target/release/switch-tv-load-viewer nuc:switch-tv-probe/
   sudo cat /etc/switch-tv/probe-token.env | ssh nuc 'umask 077; cat > switch-tv-probe-token.env'
   ```

On NUC:

1. Install the token and the probe:

   ```sh
   sudo install -D -m 600 ~/switch-tv-probe-token.env /etc/switch-tv/probe-token.env
   rm ~/switch-tv-probe-token.env
   cd ~/switch-tv-probe
   sudo NODE="$(mise which node)" deploy/probe/install.sh probe
   ```

2. If ufw is on, let Dozor scrape it:

   ```sh
   sudo ufw allow in on tailscale0 from 100.122.18.109 to 100.93.201.83 port 9107 proto tcp comment 'switch-tv probe metrics from Dozor'
   ```

3. Check as on Kvant, at `http://100.93.201.83:9107/metrics`.

On Dozor, in `/srv/apps/monitoring`:

1. Copy [switch-tv-alerts.yml](switch-tv-alerts.yml) to
   `config/prometheus/alerts/switch-tv.yml`.
2. Back up `config/prometheus/prometheus.yml`. Add
   `- /etc/prometheus/alerts/switch-tv.yml` under `rule_files`, and the
   `switch-tv-probe` job from [prometheus-scrape.yml](prometheus-scrape.yml)
   under `scrape_configs`. Edit the file in place (`sudoedit` does): the
   container mounts that one file.
3. Check and reload:

   ```sh
   docker exec prometheus promtool check config /etc/prometheus/prometheus.yml
   docker kill -s HUP prometheus
   ```

4. Check that `up{job="switch-tv-probe"}` is 1 for both hosts. Then prove the
   push once: on Kvant, `sudo systemctl stop switch-tv-probe-stream`, wait for
   the ntfy message from `alerts-critical` (about 7 minutes), and start it again.

Record the changes with their date in the Kvant, NUC and Dozor host notes in
Machinum.

To upgrade, repeat the build, the install and, for NUC, the copy. Running
`install.sh stream` again also renews the tokens; do that, and copy
`probe-token.env` to NUC again, within a year. An expired token stops the stream
and pages.

### Remove the probes

On Dozor, take the rule file, its `rule_files` line and the scrape job out, and
send `HUP` again. On NUC and Kvant:

```sh
sudo systemctl disable --now switch-tv-probe.service
sudo rm /etc/systemd/system/switch-tv-probe.service /etc/switch-tv/probe.env /etc/switch-tv/probe-token.env
sudo rm -r /usr/local/lib/switch-tv/probe
sudo systemctl daemon-reload
```

On Kvant, also:

```sh
sudo systemctl disable --now switch-tv-probe-stream.service switch-tv-probe-packager.service
sudo rm /etc/systemd/system/switch-tv-probe-stream.service /etc/systemd/system/switch-tv-probe-packager.service
sudo rm /etc/switch-tv/probe-stream.env /etc/switch-tv/probe-packager.env
sudo rm /usr/local/lib/switch-tv/bin/switch-tv-packager /usr/local/lib/switch-tv/bin/mediamtx
sudo systemctl daemon-reload
```

Delete the ufw rules added above with the same commands after `ufw delete`.
Removing the services does not revoke the tokens; only a new relay signing key
does.

## Try it locally

[local.sh](local.sh) runs Prometheus 3.16.0 and Grafana 13.3.1 as containers on
the host network, bound to 127.0.0.1, with the dashboards provisioned. Pass the
local targets as `component=host:port`, and `QOE_DB` the Postgres of
`make control` for the per-stream dashboard:

```sh
TEXTFILE_DIR=/tmp/transcode-metrics QOE_DB=127.0.0.1:4483 deploy/monitoring/local.sh \
  relay=127.0.0.1:4640 control=127.0.0.1:4641 ingest=127.0.0.1:4642 \
  packager=127.0.0.1:4643 chat-gateway=127.0.0.1:4644 chat=127.0.0.1:4645
```

A target named `probe` is scraped as the `switch-tv-probe` job. Prometheus loads
the alerts and shows them at `/alerts`; nothing local sends them.

`make probe-alert` proves that they fire, in about 15 minutes, with Docker
([alert-test.mjs](../probe/alert-test.mjs)). It runs the `promtool` tests, then a
local relay that needs tokens, a test stream, the packager, a probe and this
Prometheus. It fails if anything alerts in 6 minutes of healthy playing, stops
the test stream, waits for `SwitchTVProbeNotPlaying` to fire on both tiers, and
starts the stream again until they resolve. Its ports are 4800 to 4807
(`ALERT_PORT` moves them).

Then open `http://127.0.0.1:4651/d/switch-tv` or
`http://127.0.0.1:4651/d/switch-tv-qoe`. `dashboard.png` came from a stack started
that way: `scripts/dev.sh` with its test pattern, `make control`,
`make chat`, the ingest gateway with an SRT test stream from ffmpeg, the
transcoder, the packager, and 11 browser players reporting QoE: 6 on MoQ, 3
whose relay was unreachable (fallback after a timeout) and 2 without
WebTransport (fallback as unsupported).

`qoe-dashboard.png` came from a [load test](../../tools/load/README.md#fallback-and-qoe)
on Kvant on 2026-12-05 with `--streams 3 --viewers 60 --browsers 4 --duration 150`
and `--control`. Only browsers report QoE, so it counts 11: the 4 MoQ browsers of
the load test and 7 more started beside it by a throwaway script, 2 without
WebTransport (unsupported), 3 whose relay was unreachable (timeout) and 2 whose
path to the relay was cut for 20 s (stalls, then back on MoQ). The host was busy,
so read its figures as an example, not a measurement.

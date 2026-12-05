# Monitoring

Issues #28 and #65. Every switch-tv component serves Prometheus metrics, and
players' QoE events are stored in Postgres. The homelab's Prometheus and Grafana
run on Dozor; this directory holds what they need:

| File | What |
|---|---|
| [prometheus-scrape.yml](prometheus-scrape.yml) | The scrape job, to add to Dozor's Prometheus |
| [switch-tv-dashboard.json](switch-tv-dashboard.json) | The Grafana dashboard from Prometheus: player QoE, then server health |
| [qoe-dashboard.json](qoe-dashboard.json) | The Grafana dashboard from Postgres: QoE per stream and tier |
| [local.sh](local.sh) | Prometheus and Grafana on loopback, to try both on a local stack |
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

Nothing here changes a live host. Today only the relay runs on Kvant as a service
(`deploy/relay`); the steps for the other components apply once they run there.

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
  each was on last. Live is MoQ, fallback is LL-HLS.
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

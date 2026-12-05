# Monitoring

Issue #28. Every switch-tv component serves Prometheus metrics, and players'
QoE events are stored in Postgres. The homelab's Prometheus and Grafana run on
Dozor; this directory holds what they need:

| File | What |
|---|---|
| [prometheus-scrape.yml](prometheus-scrape.yml) | The scrape job, to add to Dozor's Prometheus |
| [switch-tv-dashboard.json](switch-tv-dashboard.json) | The Grafana dashboard: player QoE, then server health |
| [local.sh](local.sh) | Prometheus and Grafana on loopback, to try both on a local stack |
| [dashboard.png](dashboard.png) | The dashboard on a local test stream |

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

On Dozor:

1. Add the job in `prometheus-scrape.yml` under `scrape_configs` and reload
   Prometheus. Check that `up{job="switch-tv"}` is 1 for each component that runs.
2. Import `switch-tv-dashboard.json` into Grafana and choose the Prometheus
   data source when asked. Its UID is `switch-tv`.

Record both changes with their date in the Kvant and Dozor host notes in Machinum.

## The dashboard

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

## Try it locally

[local.sh](local.sh) runs Prometheus 3.16.0 and Grafana 13.3.1 as containers on
the host network, bound to 127.0.0.1, with the dashboard provisioned. Pass the
local targets as `component=host:port`:

```sh
TEXTFILE_DIR=/tmp/transcode-metrics deploy/monitoring/local.sh \
  relay=127.0.0.1:4640 control=127.0.0.1:4641 ingest=127.0.0.1:4642 \
  packager=127.0.0.1:4643 chat-gateway=127.0.0.1:4644 chat=127.0.0.1:4645
```

Then open `http://127.0.0.1:4651/d/switch-tv`. The screenshot above came from a
stack started that way: `scripts/dev.sh` with its test pattern, `make control`,
`make chat`, the ingest gateway with an SRT test stream from ffmpeg, the
transcoder, the packager, and 11 browser players reporting QoE: 6 on MoQ, 3
whose relay was unreachable (fallback after a timeout) and 2 without
WebTransport (fallback as unsupported).

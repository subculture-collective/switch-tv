# Load test

Synthetic viewers on a local stack of its own, split between the MoQ and LL-HLS
tiers, with a few real browsers measuring latency, and a report.

## Run

```sh
make load                                                  # 10 streams, 1,000 viewers
make load LOAD_ARGS="--streams 2 --viewers 100"
```

On a shared host, keep it with the other batch work:

```sh
systemd-run --user --scope -p Slice=batch.slice make load
```

`make load` builds what the test needs (the pinned `moq` and `moq-relay`,
MediaMTX, Playwright's Chromium and the [headless viewer](viewer/src/main.rs)),
then [load.mjs](load.mjs):

1. starts a relay that refuses anonymous sessions, its auth server and a new
   signing key, all on loopback;
2. publishes `load-1.hang` … `load-N.hang`: 720p30 test pictures with the wall
   clock burned in as a barcode, one x264 encoder each, through `moq import ts`;
3. starts the [packager](../../services/packager/README.md) for them, source
   rendition only, and the web app's server for the browsers' pages;
4. starts the viewers over the ramp, lets them settle for 5 s, measures, and
   stops everything it started.

The report is printed and written to `report.md` and `report.json` in
`.tools/load/<start time>/`, beside the processes' logs and the run's signing key.
It exits with status 1 if a process of the stack died or a viewer never got media.

| `LOAD_ARGS`    | Default | Meaning                                                     |
| -------------- | ------- | ----------------------------------------------------------- |
| `--streams`    | 10      | Publishers                                                  |
| `--viewers`    | 1000    | Headless viewers, spread evenly over the streams            |
| `--hls-share`  | 0.5     | Share of them on LL-HLS; the rest are on MoQ                |
| `--browsers`   | 2       | Browser viewers per tier, beyond `--viewers`                |
| `--duration`   | 60      | Seconds measured                                            |
| `--ramp`       | 30      | Seconds over which the viewers start                        |
| `--bitrate`    | `3M`    | Video bitrate of each stream                                |
| `--moq-buffer` | 300     | Media a headless MoQ viewer is taken to buffer, ms          |
| `--hls-buffer` | 1000    | The same on LL-HLS                                          |
| `--port`       | 4800    | First of six ports: relay, auth, web, HLS, two for MediaMTX |
| `--out`        |         | Report directory                                            |
| `--control`    |         | controld's URL; see [Fallback and QoE](#fallback-and-qoe)   |
| `--metrics`    | off     | Relay and packager metrics on the two ports after the six   |

## The viewers

- **Headless MoQ** viewers are in [viewer/](viewer/src/main.rs), a small Rust
  client built from the moq-dev revision the relay is. Each has a WebTransport
  session and token of the kind a browser has, reads the catalog and follows the
  first video and audio renditions at the live edge, skipping a group that is more
  than 500 ms late. Up to 100 share a process. On Kvant, at 3 Mbps, one costs
  about 4 MB of memory and 0.5% of a core, where a `moq` CLI process per viewer
  cost about 18 MB, 27 threads and 1.3%.
- **Headless LL-HLS** viewers ([hls-viewers.mjs](hls-viewers.mjs)) follow the
  source rendition and the sound with blocking playlist reloads, and download
  every part; about 4 MB and 0.4% of a core each in the same run.
- **Browsers** ([browsers.mjs](browsers.mjs)) are headless Chromium pages with
  the [player](../../web/player/README.md) on MoQ and hls.js in low-latency mode
  on LL-HLS.

Neither headless kind decodes anything. The [probe](../../deploy/monitoring/README.md#probes-and-alerts)
runs one of each around the clock.

## Fallback and QoE

By default the browsers measure each tier on its own: the MoQ player is given no
LL-HLS playlist, so it cannot fall back. With `--control URL`, the web server
passes `/api` to that controld, and each MoQ browser player gets its stream's
playlist and reports QoE to `/api/qoe`, as on the watch page. The report then
counts the players that fell back and why, and controld's Postgres holds their
events ([control](../../control/README.md#player-qoe)). A player that fell back
paints into a video element, which the burned-clock reader does not follow, so
its glass-to-glass figures stop at the fallback. Start the control plane on
ports of its own first, such as:

```sh
CONTROL_PORT=4810 CONTROL_INTERNAL_PORT=4811 CONTROL_DB_PORT=4812 CONTROL_DB_DIR= \
  WEB_PORT=4802 METRICS_ADDR=127.0.0.1:4813 make control
make load LOAD_ARGS="--control http://127.0.0.1:4810 --metrics"
```

With `--metrics`, [deploy/monitoring/local.sh](../../deploy/monitoring/local.sh)
can scrape the run and show its QoE per stream:
`QOE_DB=127.0.0.1:4812 local.sh relay=127.0.0.1:4806 packager=127.0.0.1:4807 control=127.0.0.1:4813`.

## The figures

Only the measured window counts, which starts 5 s after the last viewer did.

| Figure        | Headless                                                                                | Browser                                                         |
| ------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Latency       | Drawn to received: each frame (MoQ) or the first frame of each part (LL-HLS)            | Glass to glass: painted minus the burned clock, per new picture |
| Start-up      | Viewer start to first media                                                             | Page opened to first picture                                    |
| Stall         | Media arrived after a player holding the buffer would have needed it, or stopped coming | The picture stood still for over 500 ms                         |
| Time stalled  | From the missed playout time until the buffer is full again, as a share of time watched | Time the picture stood still                                    |
| Media skipped | Holes of over 100 ms in capture time: what the viewer never got                         | Not measured; it shows as a stall                               |
| Errors        | Failed sessions, subscriptions and requests                                             | Player and hls.js errors, fatal or not                          |

Headless viewers know a picture's age only from the catalog clock (MoQ) or the
playlist dates taken from it (LL-HLS). Through `moq import ts`, which the test
publishes with, that clock runs ahead of the picture by a different amount each
session: 39 to 191 ms in runs on Kvant on 2026-12-05 (SRT ingest no longer does,
since [#100](https://github.com/subculture-collective/switch-tv/issues/100)).
[clock.mjs](clock.mjs) decodes each stream's barcode before and after the run,
and the headless latencies have the first reading taken off. The report lists
both readings.

## Limits

- Viewers, publishers, relay and packager run on one host over loopback. Nothing
  here measures a network, and a busy generator makes the figures worse: read
  them with the load average the report gives. Viewers from several machines are
  [#78](https://github.com/subculture-collective/switch-tv/issues/78).
- Publishers bypass the ingest gateway, and nothing is transcoded: every viewer
  watches the source rendition.
- LL-HLS viewers speak HTTP/1.1 to the packager, with no CDN, and use no token,
  as the packager asks for none yet.
- A headless viewer's stalls are a model of a player with a fixed buffer. It does
  not change its speed or rendition as real players do.

## Test

`make check` runs `make check-load`: Node tests of the figures, the playlist
reader and the split of viewers, and `cargo clippy` and tests for the viewer.
The viewer's moq-dev revision must match
[scripts/install-moq.sh](../../scripts/install-moq.sh); a test checks that.

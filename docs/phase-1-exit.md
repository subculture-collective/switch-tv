# Phase 1 exit test

Issue [#34](https://github.com/subculture-collective/switch-tv/issues/34). The
roadmap ([#2](https://github.com/subculture-collective/switch-tv/issues/2)) sets
the gate: 10 concurrent streams and 1,000 synthetic viewers, with p95 latency
under 1 s on MoQ and under 4 s on LL-HLS, and the fallback rate recorded.

This page is evidence for the owner's decision. The owner accepts the gate or
not, and decides what phase 2 covers.

## The run

Run on Kvant on 2026-12-05, 09:27:46 to 09:34:13 UTC, at commit `53292c8` with
this PR's changes to the load harness:

```sh
systemd-run --user --scope -p Slice=batch.slice make load LOAD_ARGS="--streams 10 \
  --viewers 1000 --browsers 3 --duration 300 --ramp 60 --port 4900 --metrics \
  --control http://127.0.0.1:4910"
```

- 10 streams, each a 720p30 H.264 picture at 3 Mbps with AAC and the wall clock
  burned in, from its own x264 encoder through `moq import ts`, into a relay that
  refuses sessions without a token.
- 1,000 headless viewers: 500 on MoQ and 500 on LL-HLS, 50 of each per stream,
  started over 60 s.
- 6 headless Chromium pages: 3 with the switch-tv player on MoQ and 3 with hls.js
  on LL-HLS. The MoQ players had their stream's LL-HLS playlist, so they could
  fall back, and reported QoE to a local controld with its own Postgres.
- Measured for 300 s, starting 5 s after the last viewer started.
- Prometheus 3.16.0 and Grafana 13.3.1 from `deploy/monitoring/local.sh`
  scraped the relay, the packager and controld.

Files in [phase-1-exit/](phase-1-exit/):

| File                                                                         | What                                         |
| ---------------------------------------------------------------------------- | -------------------------------------------- |
| [report.md](phase-1-exit/report.md), [report.json](phase-1-exit/report.json) | The `make load` report                       |
| [dashboard.png](phase-1-exit/dashboard.png)                                  | The switch-tv Grafana dashboard over the run |
| [host.tsv](phase-1-exit/host.tsv)                                            | Host and test CPU and memory every 5 s       |

## Results

Every viewer started and got media for the whole window. No viewer stalled,
skipped media or reported an error.

| Tier            | Viewers | p50      | p95      | max      | Target for p95 | Stalls | Errors |
| --------------- | ------- | -------- | -------- | -------- | -------------- | ------ | ------ |
| MoQ headless    | 500/500 | 49 ms    | 101 ms   | 252 ms   | under 1 s      | 0      | 0      |
| MoQ browser     | 3/3     | 314 ms   | 332 ms   | 422 ms   | under 1 s      | 0      | 0      |
| LL-HLS headless | 500/500 | 641 ms   | 703 ms   | 834 ms   | under 4 s      | 0      | 0      |
| LL-HLS browser  | 3/3     | 1,986 ms | 2,313 ms | 2,318 ms | under 4 s      | 0      | 0      |

Headless latency is capture to receipt, with no decoding or buffering. Browser
latency is glass to glass: the time a frame was painted minus the clock burned
into it. The MoQ player holds a 300 ms target by changing its playback speed
([web/player](../web/player/README.md)), so its figure sits near 300 ms by
design. [tools/load](../tools/load/README.md#the-figures) defines each figure.

### Player QoE in Postgres

The 3 MoQ players sent 216 latency readings to controld. The query from
[control/README.md](../control/README.md#player-qoe) gave, for the `live` tier,
p50 287 ms, p95 320 ms and max 320 ms. Startup times were 103, 106 and 107 ms.
There were no rebuffer or error events.

### Fallback

0 of 3 MoQ players fell back. Each sent one `tier` event, `live` for the reason
`start`, and none other. The dashboard shows a fallback rate of 0.0% and no
fallback reasons.

Only the 3 browser players can fall back. The 1,000 headless viewers stay on
the tier they were given, so this run does not measure how often real viewers
fall back. Issue [#14](https://github.com/subculture-collective/switch-tv/issues/14)
(spike S4) is meant to answer that.

### Server side

From the dashboard: the packager sent about 1.8 Gb/s of LL-HLS from 10 muxers,
and the relay's cache held about 170 MiB after the ramp. The relay refused no
sessions and had no accept failures. The "Up" tiles show the state after the run
ended, when the relay and packager had stopped.

### Host

Kvant has 24 CPUs and 60 GiB of memory. Swap (20 GiB) was already full before
the run and stayed full. From [host.tsv](phase-1-exit/host.tsv), between the
ramp's start and the end of the window:

|                         | Average    | Peak                   |
| ----------------------- | ---------- | ---------------------- |
| Load average (1 min)    | 44.2       | 70.4                   |
| Host CPU busy           | 68%        | 79%                    |
| Test CPU, all processes | 13.3 cores | 14.4 cores             |
| Test memory             | 8.3 GiB    | 9.5 GiB                |
| Host memory available   |            | 14.4 GiB at the lowest |

The load average was 5.9 before the viewers started. The test used about 13
cores, not the 5 estimated beforehand: the 10 x264 encoders and the 6 Chromium
pages cost more than the viewers. The test ran in `batch.slice` (CPU weight 20,
memory high 14 GiB), so other services kept priority. The live relay and T3
stayed active, and no system unit failed.

## What the result does not prove

- **One host, over loopback.** Publishers, relay, packager, viewers and browsers
  all ran on Kvant. Nothing crossed a network: no packet loss, jitter, bandwidth
  limit or NAT. The roadmap notes that Kvant's 1 Gbps uplink serves about 300
  viewers at 3 Mbps; this run sent about 1.8 Gb/s of LL-HLS alone over loopback.
  Viewers from several machines are
  [#78](https://github.com/subculture-collective/switch-tv/issues/78).
- **A busy generator.** The load average reached 70 on 24 CPUs, and the test had
  a low CPU weight. That makes the figures worse, not better, but it also means
  the generator and the system under test competed for the same CPUs.
- **No ingest gateway or transcoding.** Publishers sent straight to the relay
  with `moq import ts`, bypassing the gateway and stream keys. Every viewer
  watched the source rendition; no ladder was transcoded.
- **Headless viewers do not play.** They neither decode nor adapt. Their stalls
  model a player with a fixed buffer (300 ms on MoQ, 1 s on LL-HLS).
- **Few real players.** 6 browsers, all Chromium, all on one machine. No Safari
  or Firefox, and no mobile.
- **LL-HLS without a CDN or tokens.** Headless LL-HLS viewers use HTTP/1.1
  straight to the packager, which asks for no token yet.
- **Clock correction.** Headless MoQ and LL-HLS latencies are taken from the
  catalog clock, less how far it ran ahead of the burned-in clock (103 to 168 ms
  per stream, the same before and after the run).
- **One run of 5 minutes.** It says nothing about hours of uptime, token renewal
  over a long session, or memory growth.

## For the owner to decide

1. Whether this run meets the phase 1 gate. On the figures, p95 latency was
   below both targets on every tier, and nothing stalled or failed. The limits
   above say what that covers.
2. Whether the gate needs a run that is not on loopback, such as viewers from
   other machines (#78) or real browsers on the LAN, before phase 2 starts.
3. What phase 2 covers.

# Spike S1, part 3: MoQ under delay, jitter and packet loss

Issue #13 (A4). Run on 2026-12-04 on Kvant, between two network namespaces, with `tc netem`.

Question: with 1%, 3% and 5% packet loss and 50–150 ms of added delay, what are glass-to-glass latency, stall count and time to first frame for the player?

## Answer

The Live tier's 0.3–1 s target holds with delay, ordered jitter and up to 1% random loss. It does not hold reliably from 3% loss upward.

| Path (delay is per direction) | Live tier |
|---|---|
| 50 ms or 150 ms delay, no loss | Works: 0.30 s and 0.65 s, no stalls |
| 50 ms ± 20 ms jitter, packets in order | Works: 0.29 s, no stalls |
| 50 ms delay, 1% loss | Works: 0.30 s, no stalls in 5 runs |
| 50 ms delay, 3% loss | Unreliable: 0.30 s in most runs, but 2 of 11 runs broke down |
| 50 ms delay, 5% loss | Fails: 8 of 11 runs broke down, and 3 of 3 with the relay's segmentation offload on |
| 150 ms delay, 5% loss | Fails: 12 of 12 runs broke down (9 Chromium, 3 Firefox), and 3 of 3 with offload on |
| 50 ms ± 20 ms jitter, heavy reordering | Fails: 6 of 6 runs broke down |

A run "broke down" when the video the player received fell below 80% of the 3 Mbps source over any 5 s. It then plays seconds late and is frozen much of the time. netem sets no bandwidth limit that the stream could reach, so the network had room for it: the relay was sending less than the source produced. None of the 37 broken runs (including 3 with the other congestion control and 6 with offload on) had recovered by the end of its window.

What this implies for the player and relay:

- Keep `delay="auto"` (the `@moq/watch` default). A larger buffer does not prevent the breakdown and adds its size to latency. At 3% loss, a fixed 500 ms had no freezes in 3 runs (auto had one freeze of about 0.23 s in each of its two clean 60 s runs), at 0.6 s latency. That is a small sample.
- Keep the relay on its default `delay` congestion control (BBRv3). With `loss`, playback broke down at 1% loss.
- The player needs a way down: detect that received bitrate stays under the rendition's bitrate, or that freezes repeat, then drop to a lower rung (#17) or to LL-HLS (#22). Whether a lower rung survives these paths was not tested.
- Joining is slow on long paths: 1.0 s to the first frame at 100 ms round trip and 3.7 s at 300 ms, without loss. A 1.5 s "no frame, switch to LL-HLS" rule (#22) would move every viewer on a 300 ms path off MoQ.

## Setup

- The B1 stack from this repository: moq-relay 0.17.19, moq-cli 0.14.20, the watch page with `@moq/watch` 0.6.6, built with `vite build`. Measured on the tree at `5fc4c0b`; the harness was smoke-tested again after merging `98af593`.
- Publisher: [publish-barcode.sh](publish-barcode.sh), the test publisher with a second, machine-readable clock. 720p30, x264 `zerolatency`, 1 s GOP, 3 Mbps video.
- Browsers: Chromium 156.0.8078.4 and Firefox 157.0, Playwright builds, headless.
- The player was muted, so audio is excluded: it is not downloaded. [S3](../s3-pipeline/README.md) found that an audible tile adds about 270 ms in the moq-dev player.

## Method

[run.sh](run.sh) creates unprivileged user, network and PID namespaces with `unshare`. No sudo, and nothing on the host network changes.

```
server netns: moq-relay, publisher (over loopback, never impaired)
      |  veth, tc netem on both ends
client netns: web server, browser
```

netem applies the same delay, jitter and loss to each direction, so "50 ms" means a 100 ms round trip. Loss is independent and random. Only the relay-to-viewer leg is impaired; the publisher's leg is not.

Two settings differ from a default run:

- The relay runs with `--quic-gso=false`. With segmentation offload on, the relay hands the veth several datagrams as one packet, and netem would drop or delay them together. Mean packet size at netem stayed under 1240 bytes. A repeat of three cells with offload on gave the same picture ([below](#relay-with-segmentation-offload-on-chromium-3--60-s-each)).
- The page connects to `https://` and the harness pins the relay's certificate, as a production player with a real certificate would. This skips the dev-only certificate fetch over plain HTTP. Every session was WebTransport over QUIC. The player's WebSocket fallback had nothing to connect to, so it was not measured.

**Latency.** ffmpeg draws the wall clock into each frame as 32 black or white blocks: 24 bits of milliseconds and 8 check bits. In the page, [measure.mjs](measure.mjs) reads those blocks from the player's canvas once per animation frame, after the player paints, and subtracts them from `Date.now()`. Percentiles are over all animation frames, which is what a viewer sees at a random moment. Publisher and browser share one clock.

**Stalls.** A stall is more than 200 ms without the frame clock changing. Measured over a 60 s window (180 s where stated) that starts 5 s after the first frame.

**First frame.** Time from the player getting its relay URL to the first canvas pixels that decode as a frame clock. 10 cold starts per cell, each in a fresh browser context. The web page itself is served inside the client namespace, so downloading it is not included. Starting from navigation adds 30–70 ms in Chromium and Firefox.

## Results

2026-12-04. "Broke down" is defined above. Latency percentiles pool all runs of a row, so rows where only some runs broke down mix two very different outcomes; the next table separates them.

### Matrix (player `delay="auto"`, relay default congestion control, Chromium)

| netem, each direction | Runs × s | Latency p50 / p95 (ms) | Stalls/min | Time frozen | Longest freeze | Broke down | First frame p50 / max (ms) |
|---|---|---|---|---|---|---|---|
| none (baseline) | 3 × 60 | 142 / 156 | 0 | 0% | 0 | 0 of 3 | 40 / 64 |
| 50 ms | 3 × 60 | 296 / 310 | 0 | 0% | 0 | 0 of 3 | 999 / 1191 |
| 150 ms | 3 × 60 | 648 / 661 | 0 | 0% | 0 | 0 of 3 | 3733 / 3819 |
| 50 ms, 1% loss | 3 × 60 | 296 / 308 | 0 | 0% | 0 | 0 of 3 | 1105 / 1271 |
| | 2 × 180 | 295 / 308 | 0 | 0% | 0 | 0 of 2 | |
| 50 ms, 3% loss | 3 × 60 | 304 / 1827 | 19 | 21% | 4.7 s | 1 of 3 | 1213 / 1715 |
| | 2 × 180 | 296 / 311 | 0.3 | 0.1% | 0.25 s | 0 of 2 | |
| 50 ms, 5% loss | 3 × 60 | 303 / 1631 | 24 | 26% | 2.9 s | 2 of 3 | 1534 / 1901 |
| | 2 × 180 | 308 / 5754 | 20 | 33% | 12 s | 2 of 2 | |
| 150 ms, 5% loss | 3 × 60 | 1529 / 10841 | 38 | 73% | 15 s | 3 of 3 | 4850 / 6090 |
| 50 ms ± 20 ms, in order (`rate 100mbit`) | 3 × 60 | 293 / 309 | 0 | 0% | 0 | 0 of 3 | 1196 / 1396 |
| 50 ms ± 20 ms, netem default (reorders) | 3 × 60 | 1150 / 3156 | 60 | 68% | 2.8 s | 3 of 3 | 1148 / 1551 |

The in-order jitter row and the 180 s rows come from follow-up batches the same day.

netem's own counters showed 0.9–1.3% dropped in the 1% cells, 2.6–3.6% at 3% and 4.4–6.0% at 5%.

### Clean runs and broken runs (auto delay, 60 s and 180 s together)

| netem, each direction | Clean runs: p50 / p95 (ms) | Broken runs: p50 / p95 (ms) | Broken runs: goodput over the window |
|---|---|---|---|
| 50 ms, 1% loss | 5 runs: 295–306 / 298–309 | none | |
| 50 ms, 3% loss | 4 runs: 296–305 / 302–312 | 1 run: 961 / 3643 | 0.94 Mbps |
| 50 ms, 5% loss | 1 run: 301 / 319 | 4 runs: 300–1021 / 1630–7756 | 1.45–2.55 Mbps |
| 150 ms, 5% loss | none | 3 runs: 1341–1713 / 8612–13368 | 0.86–1.12 Mbps |

At 5% loss the 180 s runs broke down 72 s and 144 s into their windows, so a clean 60 s run does not show that a longer session stays clean.

### Fixed player delay (Chromium, 3 × 60 s each)

| netem, each direction | `delay` | Latency p50 / p95 (ms) | Stalls/min | Time frozen | Broke down |
|---|---|---|---|---|---|
| 50 ms, 3% loss | 500ms | 605 / 616 | 0 | 0% | 0 of 3 |
| 50 ms, 3% loss | 1000ms | 1106 / 3628 | 13 | 24% | 1 of 3 |
| 50 ms, 5% loss | 500ms | 643 / 7868 | 19 | 41% | 2 of 3 |
| 50 ms, 5% loss | 1000ms | 2164 / 5756 | 23 | 57% | 2 of 3 |
| 150 ms, 5% loss | 1000ms | 2370 / 7527 | 23 | 67% | 3 of 3 |
| 150 ms, 5% loss | 2000ms | 6658 / 22050 | 9 | 83% | 3 of 3 |
| 50 ms ± 20 ms, reordering | 500ms | 1513 / 3479 | 55 | 86% | 3 of 3 |
| 50 ms ± 20 ms, in order | 500ms | 608 / 619 | 0 | 0% | 0 of 3 |

Fewer stalls at 1000 ms and 2000 ms on broken paths means longer freezes, not better playback.

### Relay congestion control `loss` instead of `delay` (Chromium, 1 × 60 s each)

| netem, each direction | Latency p50 / p95 (ms) | Time frozen | Goodput |
|---|---|---|---|
| 50 ms | 288 / 301 | 0% | 3.03 Mbps |
| 50 ms, 1% loss | 848 / 1381 | 59% | 0.99 Mbps |
| 50 ms, 3% loss | 1361 / 6377 | 82% | 0.49 Mbps |
| 50 ms, 5% loss | 2024 / 7907 | 93% | 0.31 Mbps |

### Relay with segmentation offload on (Chromium, 3 × 60 s each)

The relay's default, `--quic-gso=true`. A `tbf` qdisc above netem (1 Gbit/s, one-packet burst) splits the super-packets, so netem still delays and drops single datagrams: mean packet size from the relay was 1174–1230 bytes.

| netem, each direction | Latency p50 / p95 (ms) | Stalls/min | Time frozen | Broke down |
|---|---|---|---|---|
| 50 ms | 298 / 311 | 0 | 0% | 0 of 3 |
| 50 ms, 5% loss | 683 / 6815 | 29 | 47% | 3 of 3 |
| 150 ms, 5% loss | 1488 / 4946 | 53 | 75% | 3 of 3 |

### Firefox (auto delay, 3 × 60 s)

| netem, each direction | Latency p50 / p95 (ms) | Stalls/min | Time frozen | Broke down | First frame p50 / max (ms) |
|---|---|---|---|---|---|
| none | 144 / 154 | 0 | 0% | 0 of 3 | 59 / 118 |
| 150 ms, 5% loss | 1382 / 4604 | 49 | 71% | 3 of 3 | 4539 / 6793 |

Per-run values and the netem counters are in [results.json](results.json).

## Findings

1. Without loss, latency is predictable: about 55 ms of pipeline, plus the one-way delay, plus the player's delay. In `auto` mode the player's delay was 1.25 × the minimum round trip (at least 20 ms) plus 68 ms. The catalog declares 65 ms of jitter on the audio rendition, and the 68 ms appears even with audio muted. This gives 142, 297 and 647 ms for the baseline, 50 ms and 150 ms, matching the measurements within 5 ms. At this rate 0.3 s needs a round trip of about 100 ms or less, and 1 s allows about 500 ms.
2. Loss tolerance is limited by the sending side, not the player's buffer. In broken runs the player received 0.2–2.6 Mbps of a 3 Mbps stream over a link with no limit near that rate. Firefox and Chromium behaved alike.
3. The cause of the breakdown is **not established**. The release relay was built without qlog, so its congestion window was not observed. The evidence points at congestion control: changing it changes the result, and BBRv3's draft treats loss above 2% as a reason to send less, which fits no breakdowns at 1% and some at 3%. Reordering, which QUIC can mistake for loss, breaks it too. Segmentation offload is not the cause: it breaks down with offload on and off.
4. netem's plain `delay 50ms 20ms` reorders heavily: in a UDP check with packets 3 ms apart, 64% arrived out of order. With `rate 100mbit` added, none did. Real paths seldom reorder this much, so read the reordering row as a stress case.
5. First frame takes about 10–12 round trips. From the relay log at a 300 ms round trip: the browser's session was ready after 0.9 s (three round trips), then catalog track info, catalog subscribe, video track info and video subscribe ran one after another, one round trip each. Buffer fill (443 ms in `auto`) and delivery of the current group follow. Fewer sequential requests would be the thing to ask of the player or protocol.

## How far to trust the numbers

- **Decoder check.** 8 screenshots from 4 runs, read by eye: the block pattern decoded to the printed frame clock in all 8.

  | Cell | Screenshots | Read by eye: page clock − frame clock (ms) | Sampler for the same cell (ms) |
  |---|---|---|---|
  | baseline | 3 | 117, 117, 117 | first sight of a frame 135, p50 137 |
  | 50 ms, 5% loss | 3 | 265, 265, 265 | first sight of a frame 285, p50 299 |
  | baseline, after the `main` merge | 1 | 118 | minimum 136, p50 139 |
  | 50 ms ± 20 ms in order, after the merge | 1 | 267 | minimum 284, p50 301 |

  Screenshot readings are 17–20 ms below the sampler's first sight of a frame. The screenshot shows the page clock as written one animation frame before the canvas it is paired with. The first six screenshots were evenly spaced and landed at the same phase of the video frame, so they do not cover the spread within a frame.
- **Accuracy** is about one animation frame (17 ms). S1 measured about 190 ms on loopback with the moq-dev demo player and screenshots; this page and method read 142 ms. The two differ in player and method, and the gap was not investigated.
- **Harness health.** 76 steady runs, 316,758 samples, none unreadable. 4 animation-frame gaps over 100 ms in total. 110 cold starts, all reached a frame. One earlier Firefox cold-start batch at 150 ms and 5% loss crashed the harness (page closed); the harness now records such a start as failed, and the rerun started 10 of 10.
- **Shared host.** Load average was 6–23 during the runs, and some batches ran two at a time. The baseline and no-loss cells did not move with load.
- **Sample size.** Whether a run breaks down, and when, varies between identical runs. Treat "2 of 11" and "8 of 11" as rough rates.

## Not yet done

- Find the cause of the breakdown with a relay built with qlog, and report it upstream.
- Bursty loss, a bandwidth limit, competing traffic, and a real Wi-Fi or mobile path.
- Loss on the publisher's leg.
- Whether a lower rendition rides out 3–5% loss.
- Audio on: latency and stalls with the audible player.
- The WebSocket fallback under loss.
- Safari (#12).

## Reproduce

Needs ffmpeg, iproute2, unprivileged user namespaces, and the B1 tools. Ports 25480 and 25180 are used inside the namespaces only (`RELAY_PORT`, `WEB_PORT`).

The harness drives the `<moq-watch>` element the watch page had then. The page now uses [the player component](../../web/player/README.md), so run the harness on a tree that predates it, such as `98af593`, or adapt `measure.mjs` first.

```sh
cd web && npm ci && npx playwright install chromium firefox && cd ..
scripts/install-moq.sh
cd spikes/s1-impairment

./run.sh /tmp/s1/matrix                       # 8 cells × 3 runs × 60 s, then cold starts; about 35 min
CELLS="d50-j20o d50-j20@500ms d50-j20o@500ms d50-l3@500ms d50-l3@1000ms d50-l5@500ms \
  d50-l5@1000ms d150-l5@1000ms d150-l5@2000ms" TTFF_N=0 ./run.sh /tmp/s1/sweep
CELLS=d50-j20o REPS=0 ./run.sh /tmp/s1/ttff-ordered
CELLS="d50-l1 d50-l3 d50-l5" REPS=2 WINDOW=180 TTFF_N=0 ./run.sh /tmp/s1/long
RELAY_CC=loss CELLS="d50 d50-l1 d50-l3 d50-l5" REPS=1 TTFF_N=0 ./run.sh /tmp/s1/cc-loss
BROWSER=firefox CELLS="base d150-l5" ./run.sh /tmp/s1/firefox
RELAY_GSO=true CELLS="d50 d50-l5 d150-l5" TTFF_N=0 ./run.sh /tmp/s1/gso
node summarize.mjs results.json /tmp/s1/*     # prints the tables

CELLS=base REPS=1 SHOTS=3 TTFF_N=0 ./run.sh /tmp/s1/shots
node validate.mjs /tmp/s1/shots               # compare with the clock printed in each screenshot
```

Cells are defined in `run.sh`. The Firefox cold starts at 150 ms and 5% loss in the table come from a rerun (`BROWSER=firefox CELLS=d150-l5 REPS=0`).

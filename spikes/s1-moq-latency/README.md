# Spike S1: MoQ glass-to-glass latency

Question: does a stream published to a MoQ relay play in a browser in under 1 s, end to end?

Answer on loopback: yes, about 0.2 s in Chromium and Firefox. This proves the software path, not network delivery: no real network, no packet loss, one host.

## Setup (2026-12-04, Kvant)

- moq-dev/moq at `650aae7` (main, 2026-12-04), cloned to `/home/shared/Work/Switch/moq`. Built `moq-relay` and `moq` in release mode (6 min 21 s).
- Relay: `demo/relay/localhost.toml`, bound to `127.0.0.1:4443`, anonymous access. Publisher and players negotiated `moq-lite-06` over WebTransport.
- Publisher: `publish.sh`, since moved to [scripts/publish-test-pattern.sh](../../scripts/publish-test-pattern.sh) (the broadcast name became an argument). 720p30 test pattern plus a 440 Hz tone, x264 `ultrafast`/`zerolatency`, 1 s GOP, no B-frames, 3 Mbps, AAC 128 kbps, MPEG-TS piped into `moq import ts`.
- Player: the moq-dev web demo (`demo/web`, `watch.html`) served by Vite on `127.0.0.1:5173`, opened headless by [measure.mjs](measure.mjs) through Playwright 1.64.1.

## Method

ffmpeg draws the wall-clock time onto each frame just before encoding. The page shows the browser's wall clock beside the video. Each screenshot captures both, and latency is the difference. Both clocks are the same system clock.

Accuracy is about ±35 ms: one video frame at 30 fps, plus the page clock updating once per animation frame.

## Results

| Browser | Samples | Latency (ms) | Notes |
|---|---|---|---|
| Chromium (Playwright build) | 6 | 198, 181, 199, 181, 198, 181 | Median about 190 ms. WebCodecs decode, 3.0 Mbps, 30 fps |
| Firefox (Playwright build) | 2 read | 159, 125 | WebCodecs decode |
| WebKit (Playwright Linux build) | 0 | none | Connected, but "codec not supported: avc3.42c01f". The Linux WebKit build lacks H.264; this says nothing about Safari |

## Findings

1. The encode → relay → decode → render path costs about 0.12–0.2 s with no network. The 0.3–1 s target for the Live tier leaves 0.1–0.8 s for real network hops and jitter buffering.
2. The `moq` CLI already accepts RTMP, SRT, WebRTC (WHIP), RTSP and HLS input, and has a `transcode` command for a rendition ladder. It may replace a separate ingest server and transcoder (affects plan sections 4.1 and 4.2; test in S3).
3. `moq export hls` produces plain HLS and DASH with segments of at least 1 s. It does not produce LL-HLS partial segments, so the 2–4 s Fallback tier still needs its own LL-HLS packager.
4. The upstream web demo's `bun install` fails without Nix (it builds the unpublished `@moq/libav` audio polyfill). Workaround: `bun install --ignore-scripts` and a stub at `js/libav/dist/libav-opus-aac-af.mjs`. Chromium and Firefox decode AAC with WebCodecs and never load it.
5. ffmpeg's `-re` sends the first 0.5 s faster than real time (`-readrate_initial_burst`), so a clock derived from start time plus pts runs ahead. the publisher stamps the real clock instead.

## Not yet done

- Safari 26.4+ on Soyuz (real macOS H.264 decode).
- A real network path: player on another LAN host, then over the internet, then with packet loss (`tc netem`).
- Startup time to first frame (the harness only records when the player element appears).
- Several viewers and several relays (relay clustering is S3/phase 1 work).

## Reproduce

```sh
cd /home/shared/Work/Switch/moq/demo/relay
MOQ_LISTEN=127.0.0.1:4443 MOQ_WEB_HTTP_LISTEN=127.0.0.1:4443 ../../target/release/moq-relay localhost.toml &
MOQ_BIN=../../target/release/moq /home/shared/Work/Switch/switch-tv/scripts/publish-test-pattern.sh http://127.0.0.1:4443 s1.hang &
cd ../web && DEMO_NO_OPEN=1 VITE_RELAY_URL=http://127.0.0.1:4443 bun --bun vite --host 127.0.0.1 &
node /home/shared/Work/Switch/switch-tv/spikes/s1-moq-latency/measure.mjs http://127.0.0.1:5173/watch.html ./shots 6 chromium
```

# Spike S3: ingest, transcode and LL-HLS tools

Issue #9 (A1). Run on 2026-12-04 on Kvant, everything on loopback, plus a short encoder test on Almaz.

## Decision

| Job | Tool for the MVP | Evidence |
|---|---|---|
| Ingest | The moq-dev `moq` CLI: `import srt --listen` and `import webrtc --listen` (WHIP) | Both worked into moq-relay (below). RTMP not tested. |
| Transcode | `moq transcode` with VA-API on Kvant's AMD iGPU, x264 as overflow | 480p and 360p rungs published; no measurable added latency. An ffmpeg ladder benchmark puts Kvant at about 8 VA-API ladders plus about 13 x264 ladders. |
| LL-HLS | MediaMTX v1.22.1 fed by `moq export ts --delay 100ms`, copied (no re-encode) into MediaMTX over SRT | About 1.8 s glass-to-glass in hls.js. |
| GPU on Almaz | Not used for the MVP | GTX 1080 NVENC is fast (about 13x per ladder) but a third concurrent ladder fails, consistent with the GeForce limit of 8 encoder sessions. |

The LL-HLS path is a stopgap. moq-dev plans LL-HLS parts in its own HLS export ([moq-dev/moq#10195](https://github.com/moq-dev/moq/issues/10195), opened 2026-12-02). When that lands, replace MediaMTX and drop the SRT hop. If it stalls, write the packager ourselves against the moq crates (plan section 4.3).

## Results

Glass-to-glass latency uses the S1 method: ffmpeg stamps the wall clock into each frame, the page shows its own clock, and screenshots capture both. Accuracy is about ±35 ms.

### Ingest

- **SRT:** ffmpeg → `moq import srt --listen 127.0.0.1:19000 --latency 120ms` → relay → moq-dev web player: about 200 ms with the tile muted, about the same as the S1 stdin path (190 ms). The listener refuses a caller without a `streamid`, although the docs say a listener ignores it; pass one anyway.
- **WHIP:** Chromium with a fake camera POSTed an offer to `moq import webrtc --listen 127.0.0.1:18080` (see [whip.mjs](whip.mjs)). It got `201`, the peer connection reached `connected`, and the broadcast was announced. The browser's encoder sent a keyframe only about every 4 s, so the relay warned that groups exceed the join interval. Ingest must ask streamers for 1 s keyframes (OBS has the setting) or re-key in the transcoder.
- ffmpeg 7.1 on Kvant has no WHIP muxer, so OBS or a browser is the WHIP test client.

### Transcode

- `moq transcode --rung 480:1500000 --rung 360:800000 --encoder vaapi` opened VA-API H.264 encoders on `/dev/dri/renderD128` and published `a1.hang/transcode.hang`. Its catalog lists the source plus the new rungs. Rungs encode only while someone watches them.
- Latency: the 360p rung (640×360) and the source differed by under 50 ms in both muted and active tiles, inside measurement error.
- The player's stats graph showed the 360p rung's bitrate and frame rate dropping to zero between bursts while the picture kept moving. Look at this again in the transcode issue (#17).

### Encoder capacity

[ladder.sh](ladder.sh) runs K concurrent 1080p30 → 720p/480p/360p ladders over a 30 s clip with noise, and reports speed (1.0x is real time).

| Host and encoder | K | Speed per ladder | Real-time ladders (approx.) |
|---|---|---|---|
| Kvant, VA-API (AMD Radeon iGPU) | 1 / 4 / 8 | 7.99x / 2.00x / 1.01x | 8 |
| Kvant, x264 veryfast, 24 cores | 2 / 6 | 6.4x / 2.2x | 13 |
| Almaz, NVENC (GTX 1080, driver 580.159.03) | 1 / 2 / 3 | 4.1x / 13.2x / 13.2x, third ladder fails | 2 |

Kvant was not idle: load was about 10 before the test, and a Rust build ran during the x264 runs. These are ffmpeg numbers, not `moq transcode` numbers; confirm with `moq transcode` in #17. Almaz's CPUs were fully loaded (load 8.3 on 8 cores), so it is not a candidate for CPU encoding.

### LL-HLS

- MediaMTX settings: [mediamtx.yml](mediamtx.yml) (200 ms parts, 1 s segments, loopback only, MoQ server off).
- Chain: relay → `moq export ts --delay 100ms` → `ffmpeg -c copy -f mpegts srt://...` → MediaMTX → hls.js 1.5.20 with `lowLatencyMode`.
- Glass-to-glass: 1.84, 1.77 and 1.79 s ([llhls-measure.mjs](llhls-measure.mjs)); hls.js held about 1.1 s of buffer and started in 2.3 s. Within the plan's 2–4 s Fallback target.
- MediaMTX serves one rendition per path, so it doesn't build an ABR multivariant playlist from separate rungs. The MVP needs a small multivariant playlist of our own over one path per rung, or a single rung on LL-HLS at first.

### What did not work

| Attempt | Result | Matters for |
|---|---|---|
| `moq export srt --connect` into MediaMTX's SRT listener | `peer is older version than agent's minimum set`: moq-srt and MediaMTX's SRT library disagree on version | Use ffmpeg's libsrt for the hop |
| MediaMTX pulling `moqt://` from moq-relay, over QUIC and WebTransport | Relay closed with `protocol violation` (IETF moq-transport session); WebTransport attempt: `server didn't enable WebTransport` | S2 (#11): an interop gap between two shipping MoQ implementations |
| `moq export hls` | Plain HLS and DASH, segments of 1 s or more, no parts | Why MediaMTX is needed for now |

## Other findings

- **Audio adds about 270 ms in the moq-dev player.** The active (audible) tile ran about 470–485 ms behind; muted tiles about 200 ms. Chromium logs that `SharedArrayBuffer` is unavailable, so the player uses a larger audio buffer. Serve the player with cross-origin isolation (COOP/COEP headers) and measure again; this belongs to the player issues (#19, #27).
- MediaMTX enables its MoQ server on all interfaces by default (`:8892`, `:8893`). Turn it off (`moq: false`) or bind it to loopback.
- The moq CLI needs the `transcode` cargo feature for `moq transcode`; the default build lacks it. `nvidia` and `vaapi` are default features. Released binaries may differ; check them in #17.

## Reproduce

Paths assume the moq-dev checkout at `/home/shared/Work/Switch/moq` built with `cargo build --release --bin moq --features moq-cli/transcode`, and MediaMTX v1.22.1 from its GitHub releases.

```sh
# Encoder capacity
./ladder.sh vaapi 8 src1080.mp4     # src1080.mp4: 30 s of testsrc2 1080p30 with noise=alls=12:allf=t

# Chain: relay, SRT ingest, transcode, LL-HLS
moq-relay localhost.toml            # MOQ_LISTEN=127.0.0.1:14443 MOQ_WEB_HTTP_LISTEN=127.0.0.1:14443
moq --connect http://127.0.0.1:14443 --broadcast a1.hang import srt --listen 127.0.0.1:19000 --latency 120ms
ffmpeg ... -f mpegts "srt://127.0.0.1:19000?mode=caller&latency=120000&streamid=a1"   # overlay filter as in scripts/publish-test-pattern.sh
moq --connect http://127.0.0.1:14443 --broadcast a1.hang transcode --rung 480:1500000 --rung 360:800000 --encoder vaapi
mediamtx mediamtx.yml
moq --connect http://127.0.0.1:14443 --broadcast a1.hang export ts --delay 100ms \
  | ffmpeg -fflags nobuffer -i - -c copy -f mpegts "srt://127.0.0.1:18890?streamid=publish:a1&latency=120000"
node llhls-measure.mjs http://127.0.0.1:18888/a1/index.m3u8 shots 4
```

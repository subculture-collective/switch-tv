# Packager

Serves each live stream as LL-HLS with every rendition, from the video the
transcoder already encoded. Spike S3 chose MediaMTX to cut the playlists, as a
stopgap until moq-dev's HLS export writes LL-HLS parts
([moq-dev/moq#10195](https://github.com/moq-dev/moq/issues/10195), still open on
2026-12-05; the pinned `moq export hls` writes classic HLS only).

## Run

```sh
make dev                      # relay, test pattern and web app
INGEST_AUTH=off make ingest   # in a second terminal; skips stream keys
make transcode                # in a third
make packager                 # in a fourth; the first run downloads MediaMTX
```

To check stream keys instead, see [ingest](../ingest/README.md#run).

Stream to ingest, then play
<http://127.0.0.1:4470/live.hang/index.m3u8> with hls.js (`lowLatencyMode`).
The playlist exists while the stream is live, from about 4 to 7 s after
publishing starts.

Name the streams to serve in `HLS_STREAMS`, which defaults to
`TRANSCODE_STREAMS` (there is no control plane yet to list them). Mark a stream
that gets no ladder `:source-only`, as for the transcoder:

```sh
make packager HLS_STREAMS="alice.hang partner.hang:source-only"
```

| Variable             | Default                 |
| -------------------- | ----------------------- |
| `RELAY_URL`          | `http://127.0.0.1:4480` |
| `RELAY_SIGNING_KEY`  | unset                   |
| `RELAY_SUBSCRIBE_TTL`| `720h`                  |
| `HLS_LISTEN`         | `127.0.0.1:4470`        |
| `MEDIAMTX_HLS_PORT`  | `4471`, loopback        |
| `MEDIAMTX_SRT_PORT`  | `4472` UDP, loopback    |
| `MOQ_BIN`            | `.tools/bin/moq`        |
| `MEDIAMTX_BIN`       | `.tools/bin/mediamtx`   |
| `MEDIAMTX_METRICS_ADDR` | unset: no metrics    |

A relay that needs [tokens](../../control/README.md#relay-sessions), as the
managed one does, takes `RELAY_SIGNING_KEY`: `packager.sh` signs a token that
may only subscribe to the streams it was given, for `RELAY_SUBSCRIBE_TTL`.
Restart the packager before that runs out.

Each stream's playlist is at `<origin>/<name>.hang/index.m3u8`. To have the
control plane hand that to viewers, set its
`HLS_URL=http://127.0.0.1:4470/{broadcast}/index.m3u8`.

MediaMTX is pinned by version and SHA-256 in
[scripts/install-mediamtx.sh](../../scripts/install-mediamtx.sh). Its settings
are in [mediamtx.yml](mediamtx.yml); everything but SRT in and HLS out is off,
including its MoQ server. `MEDIAMTX_METRICS_ADDR` turns on its Prometheus
metrics (`/metrics`: HLS muxers and sessions, paths, bytes); any address may read
them, so the listen address and the firewall decide who can. See [deploy/monitoring](../../deploy/monitoring/README.md).

## How it works

For each rendition of a live stream:

```
relay ── moq export fmp4 ── ffmpeg -c copy ──SRT──▶ MediaMTX ──▶ packager ──▶ player
```

- The packager reads the stream's catalog and `<name>/transcode.hang`, and keeps
  one copy running for the source and for each rung. The stream's sound goes with
  the source. Nothing is decoded or encoded.
- MediaMTX cuts each copy into 1 s segments with 333 ms parts, with blocking
  playlist reload and preload hints. It serves one rendition per path, so the
  packager writes the multivariant playlist: the source, the rungs from the
  tallest down, and the sound as an audio group. It waits up to 10 s after the
  source is ready for every rung, because players read this playlist once.
- The packager proxies MediaMTX's media playlists, parts and segments, and moves
  their times onto MoQ's clock.

The copy goes through fragmented MP4, not the MPEG-TS of spike S3, because
`moq export ts` cannot pick one rendition and the ladder's catalog lists several.
One fragment a frame keeps the export from holding a whole group.

### Times

MediaMTX starts each path's timestamps wherever it joined, and dates segments by
when their data arrived. Renditions would sit on different timelines, so a
rendition switch would jump, and `EXT-X-PROGRAM-DATE-TIME` would not be the
capture time.

To correct this, the packager fetches the newest keyframe of a rendition from the
relay and finds the same bytes in one of MediaMTX's parts. The difference between
the two timestamps is added to every part and segment of that path, so all
renditions and the sound share MoQ's presentation timeline.
`EXT-X-PROGRAM-DATE-TIME` is rewritten as the catalog's `sync.clock` plus that
time, which is the capture time [web/player/clock.ts](../../web/player/clock.ts)
computes for the MoQ player. A rendition is served only after this, and it is
done again when MediaMTX restarts its muxer.

If a publisher gives no clock, or one more than an hour from now (WHIP from
OBS 33, see [ingest](../ingest/README.md#capture-wall-clock-time)), the dates
stay MediaMTX's arrival times.

### Stream end

The playlist returns 404 within a second of the publisher leaving. The ingest
gateway withdraws the broadcast at once. A publisher that keeps its finished
broadcast readable (`moq import srt` does for 30 s without `--linger 0s`) makes
the packager try it again about every 4 s, logging a start and a stop each time,
until it goes.

## Latency

Measured on Kvant on 2026-12-05 with [latency.mjs](latency.mjs): a 720p30 stream
with the wall clock burned in as a barcode, published over SRT through the ingest
gateway, transcoded with VA-API, packaged, and played by hls.js 1.7.4 in
headless Chromium with `lowLatencyMode` and otherwise default settings.
Everything ran on one host. The load average was about 13. Each row is about 900
frames over 30 s.

| Rendition       | Glass to glass, median (max) | Playlist date minus burned clock, median | Start-up | Stalls |
| --------------- | ---------------------------- | ---------------------------------------- | -------- | ------ |
| 720p (source)   | 2399 ms (2400)               | 69 ms                                    | 242 ms   | 0      |
| 480p            | 2031 ms (2032)               | 69 ms                                    | 339 ms   | 0      |
| 360p            | 1346 ms (1347)               | 69 ms                                    | 166 ms   | 0      |
| hls.js's choice | 1394 ms (1395)               | 68 ms                                    | 164 ms   | 0      |

Within one playback the delay barely moves, but hls.js settles anywhere in a
band from one start to the next: across three runs that day every rendition fell
between 1.3 and 2.4 s. Most figures are under the plan's 2–4 s for this tier. A
player over a real network or a CDN will sit further behind; that has not been
measured.

To measure again, with the four `make` targets above running (ingest with
`INGEST_AUTH=off`):

```sh
cd web && npm ci && npx playwright install chromium && cd ..
node services/packager/latency.mjs http://127.0.0.1:5180 \
  http://127.0.0.1:4470/live.hang/index.m3u8 \
  "srt://127.0.0.1:4481?mode=caller&latency=120000&streamid=live.hang" /tmp/llhls
```

## Test

`make check` runs the unit tests. `make e2e` runs
[web/e2e/hls.spec.ts](../../web/e2e/hls.spec.ts), which publishes a stream,
transcodes and packages it, and checks that:

- the multivariant playlist lists the source, both rungs and the sound;
- each video rendition holds the exact bytes the relay carries, dated within
  2 ms of the keyframe's capture time, and the sound has the relay's timestamps;
- hls.js in low-latency mode plays it no more than 4 s behind capture through
  rendition switches, and every rendition dates the burned-in clock alike, to
  within a frame (and within 300 ms of it);
- the playlist goes away when the publisher stops.

That test runs after the other e2e tests, because its encoding disturbs the ones
that time a clock burned into the picture (run it alone with
`npx playwright test e2e/hls.spec.ts --no-deps`). The packager's three ports
start at `E2E_HLS_PORT` (default `E2E_CONTROL_PORT` + 8, which is 4510).
[web/e2e/fallback.spec.ts](../../web/e2e/fallback.spec.ts) runs a second packager
on the next three ports, and a relay proxy on the one after.

## Limits

- **Safari is untested.** No Apple device or `mediastreamvalidator` was
  available. Apple devices require HTTPS for LL-HLS, and the packager serves
  plain HTTP, so it needs a TLS proxy in front.
- No `EXT-X-RENDITION-REPORT`, and media sequence numbers differ between
  renditions. hls.js switches correctly; Safari's behaviour is unknown.
- Every rung of a packaged stream is encoded for as long as the stream is live,
  whether or not anyone watches, because the packager reads them all.
- The segment settings assume 1 s keyframes. Only H.264 with AAC has been
  tested, from SRT ingest and `moq import ts`; WHIP with Opus has not. An RTMP
  stream played too (a manual check, without a ladder), but its timestamps are
  whole milliseconds, and MediaMTX warned that a part's duration changed from
  333 to 334 ms, which it says iOS clients reject. An SRT run beside it did not.
- No access control on the HLS itself: anyone who can reach the packager can
  watch, token or not. No CDN setup.

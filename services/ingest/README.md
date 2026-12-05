# Ingest gateway

Accepts WHIP and SRT from a streamer and publishes each stream to the relay as a
MoQ broadcast. Spike S3 chose the moq-dev `moq` CLI for this, so the gateway is
[ingest.sh](ingest.sh), which starts and stops `moq import` listeners.

There are no stream keys yet: anyone who can reach a port can publish to it. The
listeners bind 127.0.0.1 unless `INGEST_BIND` names another IPv4 address (use one
real address, not `0.0.0.0`, because WHIP advertises it to the streamer).

## Run

```sh
make dev      # relay, test pattern and web app
make ingest   # in a second terminal
```

Stream to either URL, then open
<http://127.0.0.1:5180/?broadcast=live.hang>.

| Protocol | URL |
|---|---|
| WHIP (preferred) | `http://127.0.0.1:4482/live.hang` |
| SRT | `srt://127.0.0.1:4481?streamid=live.hang` |

## Streamer settings

Set the **keyframe interval to 1 s** and turn B-frames off. A viewer joins at a
keyframe and each keyframe starts a MoQ group, so long intervals delay joining
and the relay warns that groups exceed the join interval. A browser WHIP
publisher sent one only about every 4 s in spike S3.

- **OBS 30 or later, WHIP:** Settings → Stream → Service `WHIP`, Server
  `http://127.0.0.1:4482/live.hang`, Bearer Token empty. Settings → Output →
  Output Mode `Advanced` → Streaming: an H.264 encoder, Keyframe Interval `1 s`,
  B-frames `0`.
  Checked with OBS 33.0.3 as packaged by Arch. Debian's 30.2.3, the OBS PPA's
  32.2.0 and the official 33.0.3 Ubuntu 26.04 `.deb` have no WHIP plugin
  (`obs-webrtc`), so with those builds use SRT (not tried from OBS here).
- **SRT:** the URL must carry a `streamid`. The listener refuses a caller
  without one; its value does not choose the broadcast.

```sh
ffmpeg -re -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine \
  -c:v libx264 -preset veryfast -tune zerolatency -g 30 -bf 0 -c:a aac \
  -f mpegts -pcr_period 20 \
  "srt://127.0.0.1:4481?mode=caller&latency=120000&streamid=live.hang"
```

## Several streams

A `moq import` listener bridges exactly one `--broadcast`: it ignores the SRT
stream id for routing, and a WHIP listener is scoped to its one broadcast. So
every stream gets its own ports, and one SRT and one WHIP process:

```sh
make ingest STREAMS="alice.hang:4481:4482 bob.hang:4483:4484"
```

The format is `<name>.hang:<srt-port>:<whip-port>`. The SRT port is UDP; the
WHIP port is TCP for HTTP and UDP for media.

The CLI can run several listeners in one process (stages separated by `--`).
Separate processes keep one stream's fault away from the others and need no
router. The script still stops every listener when one exits, so a port clash or
a crash is loud; the caller restarts it. Routing many streams through one public
port by stream id or WHIP path belongs with stream keys in the control plane.

## When a stream ends

Measured on loopback with moq-cli 0.14.20:

| How the stream stops | Broadcast ends after |
|---|---|
| SRT caller closes the session (ffmpeg stopped) | 0.25 s |
| WHIP `DELETE` | under 0.1 s |
| OBS 33.0.3 Stop Streaming (WHIP) | under 0.2 s |
| SRT caller killed or network lost | about 5 s (SRT idle timeout) |
| WHIP browser killed or network lost | about 22 s (ICE disconnect) |

The CLI has no option for either timeout. An SRT streamer who reconnects before
the old session times out is live at once for new subscribers; a subscriber still
on the old session ends when it times out.

## Capture wall-clock time

Chat sync needs the capture time of the frame on screen. The hang catalog carries
one mapping per broadcast, `sync.clock: { wall, timescale }`: a frame's wall time
is `wall + PTS`, with `wall` counted from 2020-01-01. The player reads it as
`wallClock` ([web/player](../../web/player/README.md#wall-clock)); no sidecar
track is needed. The time is when ingest placed the frame, not when the camera
captured it.

The pinned build (moq-dev `650aae7` plus
[a patch](../../scripts/moq-srt-send-time.patch)) puts ingested frames on that
clock. Player time minus the time burned into the frame, on loopback on
2026-12-04 ([wallclock.spec.ts](../../web/e2e/wallclock.spec.ts)):

| Ingest | moq-cli 0.14.20 | `650aae7` | `650aae7` with the patch |
|---|---|---|---|
| SRT from ffmpeg, 120 ms latency | −8.5 to −9.5 s | +160 ms | +34 to +91 ms (median of each of 21 runs) |
| WHIP from Chromium (audio) | −10 s | within 0.1 s (VP8) | not measured again |
| WHIP from OBS 33.0.3 | decades off | decades off | not tried: OBS cannot run here |

Why each column is off:

- **0.14.20** passes the source's own timestamps through, on another timeline
  than the clock it advertises.
- **`650aae7`** ([moq-dev/moq#9633](https://github.com/moq-dev/moq/pull/9633))
  places the stream's first frame at the moment the importer reads it. SRT holds
  every packet for its receive latency first, so the clock runs that latency
  late: +70 ms at 20 ms, +160 ms at 120 ms, +367 ms at 300 ms.
- **The patch** places the first frame at the time the sender sent it, which SRT
  reports with each packet. What remains is encoding and the importer waiting
  for the frame to complete.

The stream's own timestamps have to follow the wall clock, as a live encoder's
do. Two ffmpeg settings matter when ffmpeg is the encoder:

- `-re` on ffmpeg 7.1 sends the first 0.5 s at once, which leaves every later
  timestamp 0.5 s early (+0.5 s in the table). `-readrate_initial_burst 0` does
  not stop it, since 0 means "unset"; use `0.001`.
- The importer holds each frame until the next program clock reference (PCR).
  ffmpeg's default spacing adds about 0.1 s; `-pcr_period 20` keeps it at 20 ms.

### WHIP from OBS

PR #38 recorded OBS 33.0.3 over WHIP producing timestamps around 10¹⁵ µs, on
0.14.20 and on `650aae7`. The video plays, because audio and video move
together, but the wall clock is decades off. The likely cause is the WHIP
importer switching to the times in OBS's RTCP sender reports once both tracks
have one. It is not fixed here, and was not reproduced, because OBS cannot run
on the development host; the PR for #39 holds the text for an upstream report.

Workaround: the player reports no wall clock when the time it would give is
more than an hour from the viewer's clock, so chat sync can fall back to the
time messages arrive. Streamers who need synced chat from OBS can use SRT.

## Limits found with moq-cli 0.14.20

Not checked again on the pinned build:

- A WHIP offer should list one video codec, as OBS does. With several, the
  importer can read the video as the wrong codec and drop the session
  (`annexb: missing Annex B start code`).
- A WHIP broadcast adds its video track to the catalog after audio. The web
  player follows that; a `moq export` that started before the stream did may not.
- A browser publisher needs `INGEST_CORS_ORIGIN`, and cannot read the `Location`
  header it would need to send `DELETE`. OBS is not affected by either.

0.14.20 called WHIP `import rtc`; the pinned build calls it `import webrtc`.

## Test

`make e2e` runs [ingest.spec.ts](../../web/e2e/ingest.spec.ts): two ffmpeg SRT
streams at once, and a Chromium WHIP stream with an H.264-only offer. It checks
that SRT and WHIP play on the watch page, that a `moq` CLI subscriber receives
them, and that stopping ends the broadcast within 5 s. It also runs
[wallclock.spec.ts](../../web/e2e/wallclock.spec.ts), which checks that the
player's wall clock for 60 frames of an SRT stream is within 100 ms of the time
burned into each frame. OBS is not part of the automated run.

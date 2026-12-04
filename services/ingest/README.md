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
  -f mpegts "srt://127.0.0.1:4481?mode=caller&latency=120000&streamid=live.hang"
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

## Capture wall-clock time: not delivered yet

Chat sync needs the capture time of every frame. The hang catalog already has the
mechanism, one mapping per broadcast: `clock: { wall, timescale }`, where a
frame's wall time is `wall + PTS` and `wall` counts from 2020-01-01. The pinned
player (`@moq/hang` 0.5.4) parses it and offers `wallClockTime()`, so no sidecar
track is needed.

**Do not trust `clock` on an ingested broadcast yet.** moq-cli 0.14.20 advertises
it but publishes ingested frames on other timelines. Time computed for the newest
frame, minus the time it was read, on loopback:

| Ingest | moq-cli 0.14.20 | moq-dev `650aae7` |
|---|---|---|
| SRT from ffmpeg | −8.5 s (source PTS passed through) | within 0.5 s |
| WHIP from Chromium (audio) | −10 s (timeline starts at zero) | within 0.1 s (VP8) |
| WHIP from OBS 33.0.3 | decades off (PTS around 10¹⁵ µs) | decades off |

moq-dev changed ingest timestamps on its main branch
([moq-dev/moq#9633](https://github.com/moq-dev/moq/pull/9633), included in
`650aae7`, the commit spike S3 built), but no release has it, and it does not
cover OBS. The huge OBS values appear to come from the importer moving WHIP
tracks onto the time in the sender's RTCP reports; they play normally, since
audio and video move together. That code also moves the mapping to
`sync.clock`, which the pinned player does not read.

So delivering this needs the OBS case fixed (upstream, or in a patched build), a
build from source or a release with both fixes, a joint upgrade of CLI, relay and
player, and a test of the times in the player. Even then the time is when ingest
placed the frame, not when the camera captured it.

## Other limits of moq-cli 0.14.20

- A WHIP offer should list one video codec, as OBS does. With several, the
  importer can read the video as the wrong codec and drop the session
  (`annexb: missing Annex B start code`).
- A WHIP broadcast adds its video track to the catalog after audio. The web
  player follows that; a `moq export` that started before the stream did may not.
- The CLI calls WHIP `import rtc`; later moq-dev builds call it `import webrtc`.
- A browser publisher needs `INGEST_CORS_ORIGIN`, and cannot read the `Location`
  header it would need to send `DELETE`. OBS is not affected by either.

## Test

`make e2e` runs [ingest.spec.ts](../../web/e2e/ingest.spec.ts): two ffmpeg SRT
streams at once, and a Chromium WHIP stream with an H.264-only offer. It checks
that SRT and WHIP play on the watch page, that a `moq` CLI subscriber receives
them, and that stopping ends the broadcast within 5 s. OBS is not part of the
automated run.

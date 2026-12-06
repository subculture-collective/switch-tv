# Ingest gateway

Accepts WHIP, SRT and RTMP from a streamer and publishes each stream to the relay
as a MoQ broadcast. Spike S3 chose the moq-dev `moq` CLI for this, so the gateway is
[ingest.sh](ingest.sh), which starts and stops `moq import` listeners, with
`ingestd` ([control/cmd/ingestd](../../control/cmd/ingestd/main.go)) in front of
them to check stream keys.

The public ports bind 127.0.0.1 unless `INGEST_BIND` names another IPv4 address
(use one real address, not `0.0.0.0`, because WHIP advertises it to the
streamer).

## Stream keys

A streamer goes live only with their current stream key. Streamers and admins
make a key on the account page, or with `POST /api/stream-key`
([control](../../control/README.md#stream-keys)). A key publishes one broadcast,
`<name>.hang`, where `<name>` is the owner's display name in lower case. Making a
new key replaces the old one, which stops working for the next connection.

| Protocol | Where the key goes |
|---|---|
| SRT | the stream id: `srt://host:port?streamid=<key>` |
| WHIP | the bearer token: `Authorization: Bearer <key>` (OBS: Bearer Token) |
| RTMP | the stream name: `rtmp://host:port/live/<key>` (OBS: Stream Key) |

How the check works:

- The `moq` CLI has no hook for checking keys: `import srt --listen` ignores the
  stream id, `import rtmp --listen` the stream name, and the WHIP listener
  authenticates nothing. So the listeners bind
  `INGEST_BACKEND` (127.0.0.2) on the same port numbers, and `ingestd` takes the
  public ports.
- `ingestd` asks controld's internal API (`INGEST_AUTH_URL`, default
  `http://127.0.0.1:4485`) whether the key may publish this broadcast. If the
  answer is no, or controld cannot be reached, it refuses the connection.
- **SRT:** `ingestd` relays UDP between each caller and the listener. Handshake
  packets that come before the key (the induction) pass, so the listener can
  hand out its cookie. When the conclusion handshake, which carries the stream
  id, holds a valid key, `ingestd` replaces the stream id with the broadcast
  name and passes it on. Otherwise it answers with an SRT rejection: 1401
  (unauthorized) for a missing or wrong key, 1403 for another channel's key, or
  1503 if controld did not answer. ffmpeg reports the rejection and exits. Media
  from a caller whose key was not accepted never reaches the listener.
- **WHIP:** `ingestd` is an HTTP reverse proxy. A `POST` without a valid bearer
  token gets 401 (403 for another channel's key, 503 if controld did not answer).
  The token is removed before the offer goes on. `DELETE` on the session URL
  needs no key, since the URL ends in a random UUID. Media goes straight to the
  listener's UDP port, which accepts only peers whose offer it answered.
  `ingestd` also answers CORS for `INGEST_CORS_ORIGIN`, because the listener's
  `Access-Control-Allow-Headers: *` does not cover `Authorization`, and it
  exposes `Location` to the page.
- **RTMP:** `ingestd` is a TCP proxy that reads the streamer's messages. The
  handshake, `connect` and `createStream` pass; no audio, video or metadata does
  until the key is accepted. At `publish`, a valid key is replaced with the
  broadcast name. Otherwise `ingestd` answers with `NetStream.Publish.Denied` and
  a reason (no valid key, another channel's key, or controld did not answer) and
  closes the connection; ffmpeg reports it and exits. So that the key never
  reaches the listener, `ingestd` also drops the other commands that repeat it
  (`releaseStream`, `FCPublish`, `FCUnpublish`) and replaces the URL in
  `connect`. A connection publishes once and has 10 s to do it.
- Only the SHA-256 of a key is stored, and neither `ingestd` nor controld logs a
  key. The listener never sees one.

Limits:

- The key is checked when a connection starts. A stream already live with a key
  that is then replaced continues until it ends.
- RTMP is not encrypted, so the key and the media cross the network in clear
  text. RTMPS is not offered.
- Each stream keeps its own ports, so a key for `alice.hang` only works on the
  ports configured for `alice.hang`. Routing every stream through one port by
  key needs listeners started on demand; that is left for later.
- `INGEST_AUTH=off` accepts any stream id, any RTMP stream name and no bearer
  token, as before keys existed. Use it only for local tests; `make e2e` uses it for the streams that
  test media.

Relay publish tokens (#26): with `RELAY_SIGNING_KEY`, `ingest.sh` signs a token
for each stream that may publish that one broadcast and the paths beneath it,
and passes it to the listener in `MOQ_CONNECT_TOKEN`, out of the process list.
The `moq` CLI keeps one token for its whole run, and the relay closes a session
whose token has expired, so these last `RELAY_PUBLISH_TTL` (default 720 h)
rather than minutes. Shorter, per-session publish tokens need listeners started
on demand for each stream key check.

## Run

```sh
make dev       # relay, test pattern and web app
make control   # in a second terminal: accounts and the key check
make ingest STREAMS=<name>.hang:4481:4482:4479   # in a third, with your lower-case name
```

Sign up on <http://localhost:5180/account.html>, give yourself the streamer role
(see [control](../../control/README.md#run-locally)), and make a stream key.
Stream to one of these URLs with the key, then open
<http://127.0.0.1:5180/?broadcast=<name>.hang>.

| Protocol | URL |
|---|---|
| WHIP (preferred) | `http://127.0.0.1:4482/<name>.hang`, key as the bearer token |
| SRT | `srt://127.0.0.1:4481?streamid=<key>` |
| RTMP (older tools) | `rtmp://127.0.0.1:4479/live/<key>` |

To try ingest without accounts, run `INGEST_AUTH=off make ingest` and stream to
`live.hang` with any SRT stream id or RTMP stream name and no bearer token.

With `INGEST_METRICS_ADDR` set, such as `127.0.0.1:9103`, the gateway serves
Prometheus metrics at `/metrics` on that address, per broadcast: admissions by
protocol and stream key outcome (`switchtv_ingest_admissions_total`), SRT callers
it is forwarding, bytes forwarded, and packets dropped on a full queue. The
`moq import` listeners have none of their own. See [deploy/monitoring](../../deploy/monitoring/README.md).

## Streamer settings

Set the **keyframe interval to 1 s** and turn B-frames off. A viewer joins at a
keyframe and each keyframe starts a MoQ group, so long intervals delay joining
and the relay warns that groups exceed the join interval. A browser WHIP
publisher sent one only about every 4 s in spike S3.

- **OBS 30 or later, WHIP:** Settings → Stream → Service `WHIP`, Server
  `http://127.0.0.1:4482/<name>.hang`, Bearer Token your stream key. Settings → Output →
  Output Mode `Advanced` → Streaming: an H.264 encoder, Keyframe Interval `1 s`,
  B-frames `0`.
  Checked with OBS 33.0.3 as packaged by Arch. Debian's 30.2.3, the OBS PPA's
  32.2.0 and the official 33.0.3 Ubuntu 26.04 `.deb` have no WHIP plugin
  (`obs-webrtc`), so with those builds use SRT (not tried from OBS here).
- **SRT:** the URL must carry your stream key as its `streamid`. It does not
  choose the broadcast: the ports do.
- **RTMP,** for tools that have nothing newer: server `rtmp://127.0.0.1:4479/live`,
  stream key your key (OBS: Service `Custom`). H.264 and AAC, 1 s keyframes, no
  B-frames. The app name (`live`) can be anything. Checked with ffmpeg 7.1; not
  tried from OBS.

```sh
ffmpeg -re -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine \
  -c:v libx264 -preset veryfast -tune zerolatency -g 30 -bf 0 -c:a aac \
  -f mpegts -pcr_period 20 \
  "srt://127.0.0.1:4481?mode=caller&latency=120000&streamid=$STREAM_KEY"
```

For RTMP, replace the last two lines with
`-f flv "rtmp://127.0.0.1:4479/live/$STREAM_KEY"`.

## Several streams

A `moq import` listener bridges exactly one `--broadcast`: it ignores the SRT
stream id and the RTMP stream name for routing, and a WHIP listener is scoped to
its one broadcast. So every stream gets its own ports, and one process for each
protocol. One `ingestd` serves the public ports of all of them:

```sh
make ingest STREAMS="alice.hang:4601:4602:4603 bob.hang:4611:4612"
```

The format is `<name>.hang:<srt-port>:<whip-port>[:<rtmp-port>[:<mix-port>]]`. The SRT port
is UDP; the WHIP port is TCP for HTTP and UDP for media; the RTMP port is TCP. A
stream without an RTMP port, like `bob.hang` here, takes no RTMP.

The CLI can run several listeners in one process (stages separated by `--`).
Separate processes keep one stream's fault away from the others and need no
router. The script still stops every listener when one exits, so a port clash or
a crash is loud; the caller restarts it. Routing many streams through one public
port by key would need listeners started on demand (see [Limits](#stream-keys)).

## The Stage mix

A stream can take a Stage mix ([services/mixer](../mixer/README.md)) on a fifth
port: `<name>.hang:<srt-port>:<whip-port>:<rtmp-port>:<mix-port>`, with the RTMP
port left empty for none (`alice.hang:4601:4602::4605`). That port runs one more
`moq import webrtc` listener, on 127.0.0.1 for both HTTP and media and without a
key, which publishes the same broadcast as the streamer's own feed. `ingestd` does
not proxy it.

The relay serves the newest publisher of a name and falls back to the one before
when it ends. So while the mixer has a WHIP session open, viewers of `<name>.hang`
see the mix. When the mixer ends the session with `DELETE`, they see the
streamer's feed again, which kept publishing all along. The mixer README has the
measurements.

The pinned build asks a WHIP publisher for a keyframe when a video line has gone
1 s without one ([scripts/moq-webrtc-keyframe.patch](../../scripts/moq-webrtc-keyframe.patch)).
Chrome keys only when asked, so without it late viewers of the mix would start
from its first frame. The patch applies to every WHIP stream, so it also gives a
browser streamer 1 s groups. OBS, which keys on its own schedule, was not tried
with it.

## When a stream ends

How long the relay goes on announcing the broadcast after the streamer stops,
which is also how long the [directory](../../control/README.md#directory-and-viewer-counts)
lists it. Measured on loopback:

| How the stream stops | moq-cli 0.14.20 | Pinned build, 2026-12-05 |
|---|---|---|
| SRT caller closes the session (ffmpeg stopped) | 0.25 s | 0.2 s |
| WHIP `DELETE` | under 0.1 s | not timed; `make e2e` allows 5 s |
| OBS 33.0.3 Stop Streaming (WHIP) | under 0.2 s | not tried |
| SRT caller killed or network lost | about 5 s (SRT idle timeout) | 5.2 s |
| WHIP browser closed or killed without `DELETE`, or network lost | about 22 s (ICE disconnect) | 5.9 s (5 s without a packet) |
| RTMP publisher stopped (ffmpeg interrupted) | not tried | 0.5 s |
| RTMP publisher killed | not tried | under 0.1 s |
| RTMP publisher silent (ffmpeg frozen), as on a lost network | not tried | 30 s (the listener's idle timeout) |

The RTMP rows were timed on a loaded host, where SRT took 0.5 s when stopped and
5.3 s when killed.

The pinned `moq import` keeps a cleanly ended broadcast announced for another
30 s unless told otherwise, so [ingest.sh](ingest.sh) runs it with
`--linger 0s`. A viewer already watching still gets the end of the stream; one
who arrives afterwards gets nothing.

A WHIP publisher that sends nothing for 5 s is gone: media flows many times a
second, and a closed tab or a lost network sends no `DELETE`. Without
`scripts/moq-whip-idle.patch` the session lasted until str0m's ICE gave up, which
keeps a pair alive for 15 s after the publisher's last check, about 22 s in all
(#103). A network that drops out for longer than 5 s ends the stream, and the
streamer has to reconnect; OBS does that on its own.

The CLI has no option for the SRT timeout. An SRT streamer who reconnects
before the old session times out is live at once for new subscribers; a
subscriber still on the old session ends when it times out.

## RTMP latency compared with SRT

RTMP adds no latency over SRT on loopback. Measured on Kvant on 2026-12-05 with
[latency.mjs](latency.mjs): ffmpeg 7.1 publishes 720p30 with the wall clock
burned into each frame, SRT and RTMP taking turns, and the web player plays it
over MoQ in headless Chromium. About 600 frames a session. The host was shared
(load average 9 to 40).

| Ingest | Sessions | Glass to glass, median of each session | Player clock minus burned clock, median of each session |
|---|---|---|---|
| SRT, 120 ms receive latency | 5 | 447–470 ms | +1 ms |
| RTMP | 10 | 292–318 ms | +39 to +87 ms in nine, +217 ms in one |

RTMP was 130 to 180 ms ahead because SRT holds every packet for its receive
latency. This says nothing about a real network: RTMP runs over TCP, so a lost
packet holds back everything behind it, and the delay grows on a lossy or full
uplink. The [plan](../../docs/architecture-plan.md#41-ingest-gateway) expects
about a second there. Neither that nor OBS has been measured.

To measure again, with `make dev` and `INGEST_AUTH=off make ingest` running:

```sh
cd web && npm ci && npx playwright install chromium && cd ..
node services/ingest/latency.mjs http://127.0.0.1:5180 http://127.0.0.1:4480 \
  live.hang 5 rtmp://127.0.0.1:4479/live/x \
  "srt://127.0.0.1:4481?mode=caller&latency=120000&streamid=live.hang"
```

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
2026-12-04 and 2026-12-05 ([wallclock.spec.ts](../../web/e2e/wallclock.spec.ts)):

| Ingest | moq-cli 0.14.20 | `650aae7` | `650aae7` with the first patch | `650aae7` with the current patch |
|---|---|---|---|---|
| SRT from ffmpeg, 120 ms latency | −8.5 to −9.5 s | +160 ms | +34 to +121 ms (median of each run; 282 ms once) | +1 ms (median of each of 30 runs; every frame within −7 to +2 ms) |
| WHIP from Chromium (audio) | −10 s | within 0.1 s (VP8) | not measured again | not measured again |
| WHIP from OBS 33.0.3 | decades off | decades off | not tried: OBS cannot run here | not tried |

Why each column is off:

- **0.14.20** passes the source's own timestamps through, on another timeline
  than the clock it advertises.
- **`650aae7`** ([moq-dev/moq#9633](https://github.com/moq-dev/moq/pull/9633))
  places the stream's first frame at the moment the importer reads it. SRT holds
  every packet for its receive latency first, so the clock runs that latency
  late: +70 ms at 20 ms, +160 ms at 120 ms, +367 ms at 300 ms.
- **The first patch** placed the first frame at the time the sender sent it,
  which SRT reports with each packet. That still varied from session to
  session (issue #100), because an encoder that is starting up sends its first
  frames late and together: ffmpeg sent frames 0–2 between 20 and 100 ms late,
  more on a loaded host, and the whole session's clock ran that much ahead. The
  first PES was also an audio frame, whose PTS runs about 21 ms off the video's
  in ffmpeg's output, which added a steady +22 ms.
- **The current patch** holds the stream's first 0.5 s of SRT payloads, by
  their send times, before the importer reads them. Each PES header in them
  gives one estimate of when PTS zero was sent: its payload's send time minus
  its PTS. A frame is never sent before it was captured, so the smallest
  estimate is the frame that waited least, and the importer places the clock
  there. What remains is that frame's encoding time, about 1 ms with x264
  `ultrafast`. A new stream reaches viewers 0.5 s later; latency after that is
  unchanged.

**RTMP** gets no such correction: the patch changes the SRT importer only. The
player's clock for an RTMP stream usually ran 40 to 90 ms late, once 217 ms
([above](#rtmp-latency-compared-with-srt)), so synced chat shows that much early.
The likely cause is the one `650aae7` has for SRT: the first frame places the
clock, and an encoder that is starting up sends it late. Streamers who need chat
within 100 ms of the picture should use SRT.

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

`make e2e` runs [streamkey.spec.ts](../../web/e2e/streamkey.spec.ts): a streamer
makes a key on the account page and replaces it, then publishes over SRT (ffmpeg),
RTMP (ffmpeg) and WHIP (Chromium) with no key, the replaced key and the current
key; only the current key goes live, and the RTMP stream plays on the watch page.
The Go tests in `control/ingest` check the SRT handshake handling, the RTMP proxy
and the WHIP proxy without the `moq` CLI, and `control/auth` checks making,
replacing and checking keys against Postgres.

[ingest.spec.ts](../../web/e2e/ingest.spec.ts) runs on a second ingest with
`INGEST_AUTH=off`: two ffmpeg SRT streams at once, and a Chromium WHIP stream
with an H.264-only offer. It checks that SRT and WHIP play on the watch page,
that a `moq` CLI subscriber receives them, and that stopping ends the broadcast
within 5 s. [wallclock.spec.ts](../../web/e2e/wallclock.spec.ts), which checks that the
player's wall clock for 60 frames of an SRT stream is within 100 ms of the time
burned into each frame. OBS is not part of the automated run.

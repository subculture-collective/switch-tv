# switch-tv player

The player our pages embed. It plays one broadcast through an engine behind our
own interface: the MoQ engine wraps `@moq/watch`, the LL-HLS engine wraps
hls.js, and the Stage engine wraps livekit-client for the [front row](#front-row).
It picks the engine itself and switches between them; see [Tiers](#tiers). The
watch page (`web/src/watch.ts`) uses it.

## Use

```ts
import { createPlayer } from "../player/index.ts";

const player = createPlayer(document.getElementById("player")!, {
  relayUrl: "http://127.0.0.1:4480",
  hlsUrl: "http://127.0.0.1:4470/test.hang/index.m3u8",
  broadcast: "test.hang",
  muted: true,
});
player.on("latency", ({ ms }) => console.log(ms));
```

The player adds a canvas (MoQ) or a video element (LL-HLS) to the container,
sized to its width, and starts playing.

| Member                              | Meaning                                                                                                                                                                                                              |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createPlayer(container, options)`  | Options: `relayUrl` or `session` (see [Relay tokens](#relay-tokens)), `broadcast`, `hlsUrl` (see [Tiers](#tiers)), `muted` (default `false`), `volume` (0 to 1, default 1), `frontRow` (see [Front row](#front-row)) |
| `play()`, `pause()`, `paused`       | Pause holds the picture and silences the sound. Play resumes at the live edge                                                                                                                                        |
| `muted`                             | Read or set. Browsers play no sound until the viewer has interacted with the page                                                                                                                                    |
| `volume`                            | Read or set, clamped to 0 to 1. Setting it does not unmute                                                                                                                                                           |
| `tier`, `rung`, `latency`           | Latest values of those events                                                                                                                                                                                        |
| `wallClock`                         | When the frame on screen was captured, as a `Date`; see [Wall clock](#wall-clock)                                                                                                                                    |
| `on(event, listener)`               | Returns a function that stops listening. A late listener gets the latest value at once                                                                                                                               |
| `joinFrontRow()`, `leaveFrontRow()` | Takes a front-row seat and watches the Stage room, or leaves it; see [Front row](#front-row)                                                                                                                         |
| `close()`                           | Stops playback, removes the canvas and gives back a front-row seat                                                                                                                                                   |

| Event      | Value                                                                                                                                                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tier`     | `{ tier, reason }`: `"live"` (MoQ), `"fallback"` (LL-HLS) or `"stage"` (the front row), and why; once at start and at every change. See [Tiers](#tiers)                                                                                                     |
| `frontRow` | `{ available }`: whether the stream's Stage room is live with a seat free, while not in the front row. Only with a `frontRow` option                                                                                                                        |
| `rung`     | `{ id, width, height, bitrate }` of the video on screen; before the first picture, of the one selected. Fields the stream does not declare are `undefined`                                                                                                  |
| `latency`  | `{ ms, targetMs }`, twice a second while playing and on screen. See [Latency](#latency)                                                                                                                                                                     |
| `startup`  | `{ ms }`, once: from the start until the first picture moves, on whichever tier                                                                                                                                                                             |
| `rebuffer` | `{ ms }`: a picture that stalled while it should have played moves again, after this long. A switch of tier ends a stall                                                                                                                                    |
| `error`    | `{ code, message, fatal }`. `unsupported`: no video rendition this browser can decode. `connection`: no session with the relay; not fatal while the engine is still retrying. A MoQ failure the player falls back from is reported as a tier change instead |

## Tiers

The player starts on MoQ (the live tier) and falls back to LL-HLS (the fallback
tier), as section 4.7 of the [architecture plan](../../docs/architecture-plan.md)
lays out. It needs the broadcast's LL-HLS playlist for that: the `hlsUrl` option,
or the `hls_url` the session endpoint returns when controld has `HLS_URL` set
([packager](../../services/packager/README.md)). Without either it stays on MoQ,
and so it does with a session that returns no `hls_url`: the player falls back
only to a playlist it already knows.

Each `tier` event gives the reason:

| Reason        | Tier       | When                                                                                                                    |
| ------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| `start`       | `live`     | At start, in a browser with `WebTransport` and `VideoDecoder`                                                           |
| `unsupported` | `fallback` | At start, in a browser without them, or when MoQ reports that it can decode none of the renditions                      |
| `timeout`     | `fallback` | MoQ showed no picture within 1.5 s of the start                                                                         |
| `error`       | `fallback` | The MoQ session failed for good, such as a refused token that cannot be renewed                                         |
| `stalls`      | `fallback` | During playback, the MoQ picture stalled three times within 30 s, or once for 2 s                                       |
| `retry`       | `live`     | MoQ played again; see below                                                                                             |
| `seat`        | `stage`    | The viewer took a front-row seat and the room showed a picture                                                          |
| `left`        | `live`     | Back from the front row: the viewer left, the room dropped them or the seat lapsed. `fallback` in a browser without MoQ |

A stall is a picture that has not changed for 500 ms while it should be playing:
not paused and on screen.

At start, and after a fatal error, there is no picture worth keeping, so the
player replaces MoQ with LL-HLS at once. After stalls it switches without a gap:
it starts LL-HLS silently in an invisible layer over the MoQ canvas, keeps MoQ on
screen, and swaps the two when the video first plays. hls.js can only start
decoding at a keyframe, at the start of a segment or an independent part, so the
first picture it shows, and the switch, lands on one. If LL-HLS does not play
within 10 s the player stays on MoQ and tries again after the next stall. The
picture jumps back by the difference in latency, about 1 to 2 s.

On LL-HLS for any reason but `unsupported`, the player tries MoQ again the same
way after 10 s, then 20, 40 and so on up to every 5 minutes. A try that shows no
picture within 10 s is dropped. `@moq/watch` subscribes at the start of the
newest group, which is a keyframe.

`make e2e` checks this in
[web/e2e/fallback.spec.ts](../e2e/fallback.spec.ts) through a proxy in front of
the relay that can drop all traffic: the player starts on LL-HLS without
`WebTransport` and without `VideoDecoder`, and when the relay is cut off before
the start. With the relay cut off mid-stream it switches to LL-HLS (3.9 s after
the cut on Kvant on 2026-12-05, in one run), and back to MoQ at the first retry
once the relay returns.

`@moq/watch` can also reach the relay over WebSocket, but issue #22 sends browsers
without WebTransport to LL-HLS. MoQ over WebSocket is not used yet.

### LL-HLS engine

[hls.ts](hls.ts) loads hls.js only when it is needed, and plays with
`lowLatencyMode`. Safari plays the playlist itself, without rung, latency or wall
clock readings; this is untested.

- `rung` is the hls.js level playing, with the size and bitrate the playlist
  declares.
- `latency.ms` is how far playback trails the newest media the playlist lists
  (`hls.latency`), held at 2.5 s ([Latency](#latency)). Before the hold, on
  loopback, it was 1.3–2.4 s; see the
  [packager](../../services/packager/README.md#latency).
- `wallClock` is the playlist's `EXT-X-PROGRAM-DATE-TIME` for the picture on
  screen, which the packager sets to the capture time, so chat sync works on this
  tier too.
- Pause stops the video; play jumps to the live edge.
- A browser that refuses to play with sound before the viewer has interacted with
  the page gets the video muted, and sound comes on with the next `muted = false`
  after a click.

## Relay tokens

The managed relay serves only viewers with a token (#26). Instead of `relayUrl`,
pass `session`: a function that returns `{ url, ttlMs }`, the relay URL with the
token as its `jwt` parameter and how long the token lasts. The watch page uses
`relaySession` from `web/src/session.ts`, which asks the control plane's
`GET /api/session`.

The relay closes a session when its token expires, and `@moq/watch` 0.22 cannot
hand a live session a new token. So after three quarters of the lifetime the
engine fetches a new token, opens a second connection with it, waits until that
connection sees the broadcast (at most 5 s), and only then moves the player to
it and closes the old one. The new subscription starts at the latest group.
While playing, the renderer has no frame for a moment and paints the canvas black
(see [Wall clock](#wall-clock)). In `make e2e`, with 15 s tokens, the gap lasted
at most 35–83 ms across four renewals, one to three frames at 30 fps.

A failed renewal is reported as a non-fatal `connection` error and retried after
1, 2, 4, 8 and then every 10 s. A refused token is retried the same way.

## Latency

LL-HLS holds a target latency by playing up to 5% faster or slower, never by
jumping ([latency.ts](latency.ts)). `targetMs` is that target: 2.5 s, as section
4.7 of the [architecture plan](../../docs/architecture-plan.md) asks. On MoQ,
`targetMs` is the engine's own delay; nothing holds 300 ms there (#143). The rate is in
proportion to the distance from the target, rounded to 1% steps, at the full 5%
from 200 ms off on MoQ and 500 ms off on LL-HLS. Readings within 25 ms (MoQ) or
100 ms (LL-HLS) of the target leave the rate alone.

- **LL-HLS** sets `video.playbackRate` between 0.95 and 1.05 twice a second. It
  speeds up only with at least 1 s buffered ahead, so catching up does not run
  the buffer dry. hls.js starts and resumes playback at the target
  (`liveSyncDuration`), and its own rate control, which only speeds up, is off. It
  does not raise the target after a stall (`liveSyncOnStallIncrease: 0`).
- **MoQ**: `@moq/watch` 0.22 presents each frame a set delay after the earliest
  arrival it has seen for that timestamp, and the engine leaves that delay on
  `"auto"`, sized from how late frames arrive: about 100 ms on loopback. Audio
  that falls behind the clock plays up to a few percent faster until it catches
  up (the engine's time stretch, at most 200 ms behind before it skips), so a
  burst from the publisher no longer drops audio. Until 2026-12-06 the player
  used `@moq/watch` 0.6.6, which skipped every audio group older than the delay:
  RTMP audio arrives in groups of about 107 ms against an 83 ms delay, so the
  sound popped and stuttered and the picture lost frames when unmuted (#143,
  #144, #150). The player worked around three 0.6.6 faults that 0.22 fixes
  itself: only the first audio chunk of a group was a key chunk, each skipped
  group reset the clock, and a new publisher kept the old clock reference
  (#136). With the sound on, the picture draws 30 frames a second and the tone
  in `make e2e` plays over 90% of the time
  ([web/e2e/audio.spec.ts](../e2e/audio.spec.ts)).

After a stall, MoQ comes back on its own: frames that arrive late are shown as
soon as they decode, so the picture skips back to the target. The target itself
moves, though: `@moq/watch` 0.22 sizes the `"auto"` delay from the 95th percentile
of how late frames arrived, forgetting old readings with a half-life of about
20 s (`@moq/hang`'s `container/jitter.js`). A 2 s stall fills that estimate with
late frames, so the delay rises to about 800 ms on loopback, holds there and
shrinks back over about a minute. LL-HLS plays the stalled time back, and
catches up at 5% faster: 20 s per second behind.

`make e2e` checks both in [web/e2e/fallback.spec.ts](../e2e/fallback.spec.ts)
(Kvant, 2026-12-05, one run each):

| Tier   | Injected stall                                                         | Result                                                                                                                                                   |
| ------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MoQ    | The relay cut off for 2 s                                              | Latency peaked at 2.0 s, then held steady at about 800 ms (Kvant, 2026-12-07, `@moq/watch` 0.22); the test asks for three readings under 1 s within 20 s |
| LL-HLS | Every LL-HLS request held until the video had waited 2 s; 2.5 s in all | 4.9 s behind afterwards, within 200 ms of 2.5 s 53 s later. The rate stayed between 1.00 and 1.05                                                        |

### What the reading measures

On MoQ, `ms` is how far the picture on screen trails the live edge: its age
against the earliest arrival the engine has seen for a frame with that
timestamp. It includes the player's delay. It leaves out capture, encoding, the upload and
the network's one-way delay, so it is not glass-to-glass time; `wallClock` gives
that.

On loopback on 2026-12-04, with the `"auto"` delay the engine uses again since #143,
against the burned-in clock of `spikes/s1-impairment/publish-barcode.sh`, median
readings of 90–121 ms went with median glass-to-glass times of 109–141 ms (six
15 s runs, muted and audible). The 300 ms hold used in between added about 200 ms
to both.

### Program switches

The relay serves the newest publisher of a broadcast name, so the Stage mix
([services/mixer](../../services/mixer/README.md)) takes a stream's broadcast over
and gives it back. Each publisher counts its timestamps from its own zero, which its
catalog clock places. `@moq/watch` 0.6.6 kept the earliest arrival it had seen
per timestamp across publishers, so on a later timeline the picture played
without the delay and the latency reading was off by the time between the two
publishers' zeros (#136); the player reset the clock itself when the catalog's
clock changed. Since 0.22 the engine starts its clock again when a new instance
of the broadcast replaces the old one. A token renewal's new connection carries
the same broadcast and resets nothing.

## QoE

`reportQoE(player, { url, broadcast })` sends the player's events to the
control plane's collector (`POST /api/qoe`, [control](../../control/README.md#player-qoe))
until the function it returns is called. The watch page calls it right after
`createPlayer`, so it sees the start. Each request is a batch:

```json
{
  "session": "32 hex digits, new for each player",
  "broadcast": "alice.hang",
  "events": [
    { "t": 1733270400000, "type": "tier", "tier": "live", "reason": "start" },
    {
      "t": 1733270400100,
      "type": "rung",
      "tier": "live",
      "rung": "720p",
      "width": 1280,
      "height": 720,
      "bitrate": 3000000
    },
    { "t": 1733270400800, "type": "startup", "tier": "live", "ms": 800 },
    { "t": 1733270405000, "type": "latency", "tier": "live", "ms": 304, "target_ms": 300 },
    { "t": 1733270409000, "type": "rebuffer", "tier": "live", "ms": 1500 },
    {
      "t": 1733270409000,
      "type": "error",
      "tier": "live",
      "code": "connection",
      "message": "no session with the relay",
      "fatal": false
    }
  ]
}
```

- `t` is Unix milliseconds by the viewer's clock, and `tier` the tier at the time.
- `latency` is the latest reading every 5 s while playing, not every reading.
- A rebuffer counts from when the player notices the stall: on MoQ, after the
  picture has held for 500 ms, so a 2 s stall reports about 1.5 s.
- Batches go every 10 s, or at once when 50 events have gathered. When the page
  is hidden or closed, what is left goes as a beacon. A batch that fails is
  dropped, and at most 200 events wait.
- Error messages are cut to 200 characters.

## Wall clock

`wallClock` is the capture time of the frame on screen, read when called. Chat
sync uses it to line messages up with the picture. It is the catalog's wall time
of PTS zero plus the frame's presentation time, read from `sync.clock`, where the
pinned moq-dev build writes it, or from the root `clock` of older publishers
([clock.ts](clock.ts)). It is undefined before the first picture and for a
broadcast whose catalog has no clock.

A token renewal's new connection loads the catalog again, and while playing the
renderer has no frame for a moment and paints the canvas black. For up to 5 s
after a renewal, `wallClock` keeps the last frame's time through such a gap
instead of going undefined, which would release all held chat at once.
While paused, `wallClock` stays at the frame shown when the viewer paused: the
engine drops its subscription, and a renewal during the pause paints a newer
frame, which would release chat the viewer has not reached.

The time is when ingest placed the frame, which is within a few tens of
milliseconds of capture for a live encoder; `make e2e` checks it against the
burned-in clock of an SRT stream. Measurements and the OBS exception are in
[services/ingest](../../services/ingest/README.md#capture-wall-clock-time).

## Rung switching

`@moq/watch` 0.6.6 selects the video rendition itself:

- It skips renditions the catalog marks `stalled`.
- It takes the best one that fits both the size the picture is shown at (set by
  our adapter) and 80% of the relay's estimate of the available bitrate (moq-lite
  PROBE), using the bitrate each rendition declares in the catalog.
- It subscribes to the new rendition at the start of a group, which begins with a
  keyframe, and keeps the old one on screen until the new one catches up.

That last step fails when the link is slower than the rendition on screen. The old
subscription goes on taking the whole link, the new one gets no frames, and the
switch down never happens. So the adapter adds one rule: if a switch to a lower
bitrate has not reached the screen after 2 s, it stops the video download for a
moment, which drops the old subscription. The picture holds until the new rung
arrives. It tells rungs on screen apart by their size, so the rule does not work
between two renditions of the same size.

Only video has rungs here. The engine does not drop to audio only.

### Measured under a bandwidth limit

Kvant, 2026-12-04: two network namespaces as in spike S1, a 720p rung at about
3.4 Mbps and a 360p rung at 0.6 Mbps, and the relay-to-viewer link limited to
1.5 Mbps with `tc tbf` for 20–40 s.

|                                | Result                                                                                                                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@moq/watch` alone (four runs) | Selected 360p, but 360p never reached the screen while the limit lasted                                                                                                                                                           |
| With the 2 s rule (three runs) | 360p on screen about 2.5–4.5 s after the limit started                                                                                                                                                                            |
| Rest of the limited period     | Not smooth. The relay's estimate swung between about 1.2 and 50 Mbps, so the engine kept selecting 720p again and sometimes returned to it. In one 40 s run the picture held for more than 150 ms in 55 of 80 half-second samples |
| Limit removed                  | Back on 720p, no further holds                                                                                                                                                                                                    |

The remaining stutter needs a limit on how soon the player climbs back up. The
fallback to LL-HLS ([Tiers](#tiers)) takes over when the picture stalls three
times within 30 s. Repeat these runs after upgrading `@moq/watch`.

## Front row

A few viewers of a stream may watch its Stage room (#62) directly, as hidden
participants who only subscribe, for the lowest delay. The control plane caps
the seats per stream ([control](../../control/README.md#front-row)). Pass
`frontRow`, which `frontRowSeats` in `web/src/frontrow.ts` makes from the
control plane's endpoint:

- Every 5 s while not in the front row, the player asks whether the room is live
  with a seat free, and reports the answer as a `frontRow` event. The watch page
  shows a "Watch from the front row" button while it is `true`.
- `joinFrontRow()` takes a seat, or throws with the control plane's reason, such
  as `the front row is full`; the player then stays where it was. With a seat,
  [stage.ts](stage.ts) joins the room silently behind the picture on screen and
  takes over once a video plays, as LL-HLS does after stalls. MoQ closes then.
  If the room shows no picture within 10 s, the seat goes back.
- On stage the player shows each publisher's video side by side and plays their
  sound. `latency` is half the round trip to LiveKit plus the time frames wait in
  the jitter buffer, against a 300 ms target. It leaves out capture and encoding,
  which the MoQ reading includes. There is no wall clock, so chat shows messages
  as they arrive.
- The player renews the seat every 10 s. `leaveFrontRow()`, a dropped
  connection, a seat that lapses, closing the player or leaving the page gives
  the seat back and starts MoQ again, with the same 1.5 s fallback to LL-HLS as at
  the start.

`make e2e` checks this in [web/e2e/frontrow.spec.ts](../e2e/frontrow.spec.ts):
with two seats, two viewers take them and play the room's video, a third sees no
offer, stays on MoQ and gets 409, and takes the seat the first one gives back.
The first viewer's QoE batch with tier `stage` is accepted.

## Cross-origin isolation

Serve pages that embed the player with `Cross-Origin-Opener-Policy: same-origin`
and `Cross-Origin-Embedder-Policy: require-corp`; `web/vite.config.ts` does. The
page then has `SharedArrayBuffer`, which gives the engine its smaller audio buffer.
Spike S3 saw audible playback about 270 ms behind without it, in the moq-dev demo
player. With this player on loopback, audible video ran about 12 ms later without
the headers (one run). Audio output delay was not measured.

## Adding an engine

An engine is an `EngineFactory` (see `player.ts`): it renders into the container,
starts playing, reports through `emit` and `playback` (picture moving or
stalled), and implements `setPaused`, `setAudio`, `wallClock` and `close`.
`moq.ts` is the only file that imports `@moq/watch`, `hls.ts` the only one
that imports hls.js, and `stage.ts` the only one that imports livekit-client.

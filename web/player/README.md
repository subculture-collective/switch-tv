# switch-tv player

The player our pages embed. It plays one broadcast through an engine behind our
own interface: the MoQ engine wraps `@moq/watch`, and the LL-HLS engine wraps
hls.js. It picks the engine itself and switches between them; see
[Tiers](#tiers). A WebRTC engine can implement the same interface later. The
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

| Member                             | Meaning                                                                                                                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createPlayer(container, options)` | Options: `relayUrl` or `session` (see [Relay tokens](#relay-tokens)), `broadcast`, `hlsUrl` (see [Tiers](#tiers)), `muted` (default `false`), `volume` (0 to 1, default 1) |
| `play()`, `pause()`, `paused`      | Pause holds the picture and silences the sound. Play resumes at the live edge                                                                                              |
| `muted`                            | Read or set. Browsers play no sound until the viewer has interacted with the page                                                                                          |
| `volume`                           | Read or set, clamped to 0 to 1. Setting it does not unmute                                                                                                                 |
| `tier`, `rung`, `latency`          | Latest values of those events                                                                                                                                              |
| `wallClock`                        | When the frame on screen was captured, as a `Date`; see [Wall clock](#wall-clock)                                                                                          |
| `on(event, listener)`              | Returns a function that stops listening. A late listener gets the latest value at once                                                                                     |
| `close()`                          | Stops playback and removes the canvas                                                                                                                                      |

| Event      | Value                                                                                                                                                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tier`     | `{ tier, reason }`: `"live"` (MoQ) or `"fallback"` (LL-HLS), and why; once at start and at every change. See [Tiers](#tiers)                                                                                                                                |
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

| Reason        | Tier       | When                                                                                               |
| ------------- | ---------- | -------------------------------------------------------------------------------------------------- |
| `start`       | `live`     | At start, in a browser with `WebTransport` and `VideoDecoder`                                      |
| `unsupported` | `fallback` | At start, in a browser without them, or when MoQ reports that it can decode none of the renditions |
| `timeout`     | `fallback` | MoQ showed no picture within 1.5 s of the start                                                    |
| `error`       | `fallback` | The MoQ session failed for good, such as a refused token that cannot be renewed                    |
| `stalls`      | `fallback` | During playback, the MoQ picture stalled three times within 30 s, or once for 2 s                  |
| `retry`       | `live`     | MoQ played again; see below                                                                        |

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

The relay closes a session when its token expires, and `@moq/watch` 0.6.6 cannot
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

Each engine holds a target latency by playing up to 5% faster or slower, never by
jumping ([latency.ts](latency.ts)). `targetMs` is that target: 300 ms on MoQ and
2.5 s on LL-HLS, as section 4.7 of the
[architecture plan](../../docs/architecture-plan.md) asks. The rate is in
proportion to the distance from the target, rounded to 1% steps, at the full 5%
from 200 ms off on MoQ and 500 ms off on LL-HLS. Readings within 25 ms (MoQ) or
100 ms (LL-HLS) of the target leave the rate alone.

- **LL-HLS** sets `video.playbackRate` between 0.95 and 1.05 twice a second. It
  speeds up only with at least 1 s buffered ahead, so catching up does not run
  the buffer dry. hls.js starts and resumes playback at the target
  (`liveSyncDuration`), and its own rate control, which only speeds up, is off. It
  does not raise the target after a stall (`liveSyncOnStallIncrease: 0`).
- **MoQ**: `@moq/watch` 0.6.6 has no playback rate. It presents each frame a set
  delay after the earliest arrival it has seen for that timestamp. The engine
  replaces the default delay (`"auto"`, sized from the round trip, about 100 ms on
  loopback) with a fixed 300 ms, and twice a second shortens or lengthens it by at
  most 5% of the time that passed, at most 25 ms. That plays the picture up to 5%
  fast or slow. It does so only while the picture moves, since a stall is not
  drift. Each change sends the relay a subscription update. How audio sounds
  while the delay changes has not been checked by ear.

After a stall, MoQ comes back on its own: frames that arrive late are shown as
soon as they decode, so the picture skips back to the target. LL-HLS plays the
stalled time back, and catches up at 5% faster: 20 s per second behind.

`make e2e` checks both in [web/e2e/fallback.spec.ts](../e2e/fallback.spec.ts)
(Kvant, 2026-12-05, one run each):

| Tier   | Injected stall                                                         | Result                                                                                            |
| ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| MoQ    | The relay cut off for 2 s                                              | Latency peaked at 2.0 s, and was within 50 ms of 300 ms 1.9 s after the relay returned            |
| LL-HLS | Every LL-HLS request held until the video had waited 2 s; 2.5 s in all | 4.9 s behind afterwards, within 200 ms of 2.5 s 53 s later. The rate stayed between 1.00 and 1.05 |

### What the reading measures

On MoQ, `ms` is how far the picture on screen trails the live edge: its age
against the earliest arrival the engine has seen for a frame with that
timestamp. It includes the player's delay. It leaves out capture, encoding, the upload and
the network's one-way delay, so it is not glass-to-glass time; `wallClock` gives
that.

On loopback on 2026-12-04, with the `"auto"` delay used before the 300 ms hold,
against the burned-in clock of `spikes/s1-impairment/publish-barcode.sh`, median
readings of 90–121 ms went with median glass-to-glass times of 109–141 ms (six
15 s runs, muted and audible). The hold adds about 200 ms to both on loopback;
this was not measured again.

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
`moq.ts` is the only file that imports `@moq/watch`, and `hls.ts` the only one
that imports hls.js.

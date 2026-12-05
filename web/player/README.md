# switch-tv player

The player our pages embed. It plays one broadcast through an engine behind our
own interface. The MoQ engine wraps `@moq/watch`; LL-HLS and WebRTC engines can
implement the same interface later. The watch page (`web/src/watch.ts`) uses it.

## Use

```ts
import { createPlayer } from "../player/index.ts";

const player = createPlayer(document.getElementById("player")!, {
  relayUrl: "http://127.0.0.1:4480",
  broadcast: "test.hang",
  muted: true,
});
player.on("latency", ({ ms }) => console.log(ms));
```

The player adds a canvas to the container, sized to its width, and starts playing.

| Member                             | Meaning                                                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `createPlayer(container, options)` | Options: `relayUrl` or `session` (see [Relay tokens](#relay-tokens)), `broadcast`, `muted` (default `false`), `volume` (0 to 1, default 1) |
| `play()`, `pause()`, `paused`      | Pause holds the picture and silences the sound. Play resumes at the live edge                                                              |
| `muted`                            | Read or set. Browsers play no sound until the viewer has interacted with the page                                                          |
| `volume`                           | Read or set, clamped to 0 to 1. Setting it does not unmute                                                                                 |
| `tier`, `rung`, `latency`          | Latest values of those events                                                                                                              |
| `wallClock`                        | When the frame on screen was captured, as a `Date`; see [Wall clock](#wall-clock)                                                          |
| `on(event, listener)`              | Returns a function that stops listening. A late listener gets the latest value at once                                                     |
| `close()`                          | Stops playback and removes the canvas                                                                                                      |

| Event     | Value                                                                                                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tier`    | `"stage"`, `"live"` or `"fallback"`. The MoQ engine is `"live"`                                                                                                              |
| `rung`    | `{ id, width, height, bitrate }` of the video on screen; before the first picture, of the one selected. Fields the stream does not declare are `undefined`                   |
| `latency` | `{ ms, targetMs }`, twice a second while playing and on screen                                                                                                               |
| `error`   | `{ code, message, fatal }`. `unsupported`: no video rendition this browser can decode. `connection`: no session with the relay; not fatal while the engine is still retrying |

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
it and closes the old one. The new subscription starts at the latest group
while the old picture stays on the canvas. In `make e2e`, with 15 s tokens, the
picture held still for at most 35–83 ms across four renewals, one to three
frames at 30 fps.

A failed renewal is reported as a non-fatal `connection` error and retried after
1, 2, 4, 8 and then every 10 s. A refused token is retried the same way.

## Latency

`ms` is how far the picture on screen trails the live edge: its age against the
earliest arrival the engine has seen for a frame with that timestamp. It includes
the player's buffer (`targetMs`). It leaves out capture, encoding, the upload and
the network's one-way delay, so it is not glass-to-glass time; `wallClock` gives
that.

On loopback on 2026-12-04, against the burned-in clock of
`spikes/s1-impairment/publish-barcode.sh`, median readings of 90–121 ms went with
median glass-to-glass times of 109–141 ms (six 15 s runs, muted and audible).

## Wall clock

`wallClock` is the capture time of the frame on screen, read when called. Chat
sync uses it to line messages up with the picture. It is the catalog's wall time
of PTS zero plus the frame's presentation time, read from `sync.clock`, where the
pinned moq-dev build writes it, or from the root `clock` of older publishers
([clock.ts](clock.ts)). It is undefined before the first picture and for a
broadcast whose catalog has no clock.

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

The remaining stutter needs a limit on how soon the player climbs back up, or the
fallback to LL-HLS (issue #22). Repeat these runs after upgrading `@moq/watch`.

## Cross-origin isolation

Serve pages that embed the player with `Cross-Origin-Opener-Policy: same-origin`
and `Cross-Origin-Embedder-Policy: require-corp`; `web/vite.config.ts` does. The
page then has `SharedArrayBuffer`, which gives the engine its smaller audio buffer.
Spike S3 saw audible playback about 270 ms behind without it, in the moq-dev demo
player. With this player on loopback, audible video ran about 12 ms later without
the headers (one run). Audio output delay was not measured.

## Adding an engine

An engine is an `EngineFactory` (see `player.ts`): it renders into the container,
starts playing, reports through `emit`, and implements `setPaused`, `setAudio` and
`close`. `moq.ts` is the only file that imports `@moq/watch`.

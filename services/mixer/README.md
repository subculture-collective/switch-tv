# Stage mixer

Issue #66. While guests are on a streamer's Stage, the stream's broadcast shows them: a compositor mixes the LiveKit room into one picture and sound, and sends it over WHIP to the stream's ingest. When the guests leave, the streamer's own feed comes back on the same broadcast. Viewers on MoQ and LL-HLS need nothing new. Spike S7 chose this design ([spikes/s7-stage](../../spikes/s7-stage/README.md)).

| Part                                                                                            | What it does                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [web/compositor.html](../../web/compositor.html) ([compositor.ts](../../web/src/compositor.ts)) | Joins the room unseen with a `compositor` token. Draws everyone on camera into 1280x720 at 30 fps (streamer first, then guests in the order they came on camera, names at the top of each tile) and mixes every microphone. While at least one guest is on camera, it sends that as H.264 and Opus over WHIP. It goes off air 2 s after the last guest leaves.                 |
| [mixer.mjs](mixer.mjs)                                                                          | Keeps one headless Chromium on that page for each stream and restarts it when it fails. It gets the join token from controld's internal API (`POST /internal/stage/compositor`, [control](../../control/README.md#stage)) and makes the page's WHIP requests, so it always knows the session. When the page goes off air, crashes or stops, it ends the session with `DELETE`. |
| The stream's mix listener ([services/ingest](../ingest/README.md#the-stage-mix))                | `moq import webrtc` on 127.0.0.1, publishing the stream's own broadcast name.                                                                                                                                                                                                                                                                                                  |

## How the feed switches

The relay serves the newest publisher of a broadcast name and keeps the one before as a fallback. When the mix starts, it takes the broadcast over from the streamer's feed. When its WHIP session ends, the relay goes back to the feed, which never stopped publishing. The player follows both changes without leaving the stream:

- Measured in [mix.spec.ts](../../web/e2e/mix.spec.ts) in three runs: 35–83 ms between the last feed frame and the first mix frame on screen, 34–50 ms on the way back, with no error and no fallback to LL-HLS.
- moq-dev calls this a program switch. On the wire the relay re-announces the name, so a subscriber that does not follow re-announcements stays on the old source. The web player follows them. By its source, `moq transcode` starts a new ladder for each new publisher; that was not tested here.

The importer gives the mix its own capture clock (the catalog's `sync.clock`), so chat stays in step (below).

## Added latency

Measured with `make e2e` (the `mix` project) on Kvant on 2026-12-05, on loopback, with the host shared (load average about 12 on 24 cores). Two guests sent 1280x720 canvases with the wall clock burned in as a barcode. The compositor drew its own clock along the bottom (`MIXER_CLOCK=1`), and a viewer read both from each frame on screen. Four runs, median / p95 in ms; run 4 was part of a full `make e2e`:

| Measure                                              | Run 1        | Run 2     | Run 3                                                                                   | Run 4     |
| ---------------------------------------------------- | ------------ | --------- | --------------------------------------------------------------------------------------- | --------- |
| Guest camera to the mix frame's wall clock           | 57 / 83      | 49 / 54   | 100 / 107 (ingest on the moq build from before this change, without the keyframe patch) | 56 / 79   |
| Compositor canvas to the mix frame's wall clock      | 31 / 32      | 14 / 14   | 65 / 66                                                                                 | 27 / 27   |
| Guest camera to the viewer's screen                  | 286 / 337    | 52 / 53   | 287 / 304                                                                               | 253 / 319 |
| Streamer's feed (ffmpeg over SRT), encoder to screen | not measured | 446 / 463 | 473 / 474                                                                               | 451 / 468 |

- **What the mix adds is the first row: a median of 49–57 ms in runs 1, 2 and 4, and 100 ms in run 3, which used the moq build from before this change, between a guest's camera and the time ingest stamps the frame.** That covers LiveKit, the compositor's drawing, Chrome's H.264 encode and WHIP into the importer. Spike S7 measured 100 ms from guest to MoQ viewer.
- After that point a mix frame travels as any stream does. The player holds playback 300 ms behind arrival ([web/player](../../web/player/README.md)), so a viewer usually sees a guest about 300 ms late.
- Run 2 shows 52 ms because of a player bug, fixed since (#136). The mix's timestamps count from its own zero, and the player kept the feed's reference for them, so it showed mix frames as soon as they decoded and its latency reading was seconds high: about 4.5 s in `make e2e`, and 26.9 s on Kvant, where the feed had run longer before the mix. The player now starts its reference again when the catalog's clock changes ([web/player](../../web/player/README.md#program-switches)), and `mix.spec.ts` checks that the reading stays within 100 ms of 300 ms during the mix.

## Chat sync

The mix's catalog clock is the time the importer received the compositor's first frame, so a frame's wall clock is 14–65 ms after the compositor drew it, and 49–100 ms after the guest's camera saw it (medians). [Chat sync](../../web/chat/README.md) uses that clock as it does for any stream, so a chat message appears that much early relative to the guest's camera. The target is 100 ms. Before and after the mix, the streamer's feed kept its own clock: the median frame was within 1 ms of its burned clock in runs 1, 2 and 4.

## Keyframes

Chrome sends a keyframe when it starts and then only when the receiver asks for one. The pinned `moq import webrtc` asked only when a stream started, so the mix would be one MoQ group that every late viewer downloads from the start (spike S7: first frames 18–60 s old). [scripts/moq-webrtc-keyframe.patch](../../scripts/moq-webrtc-keyframe.patch), applied by `scripts/install-moq.sh`, asks for a keyframe (RTCP PLI) when a video line has gone 1 s without one. In the e2e test, a viewer who joined 5 s into the mix saw a first frame 318–334 ms old with the patch and 2.75 s old without it.

## Run

```sh
make dev & make control & make stage                        # in separate terminals
make ingest STREAMS=<name>.hang:4481:4482:4479:4478         # the fifth port takes the mix
make mix MIX_STREAMS=<name>.hang:4478
```

`<name>` is the streamer's display name in lower case, which also names their room. Open <http://localhost:5180/stage.html> as that streamer, make an invite link and join as a guest from another browser: `<name>.hang` switches to the mix and back.

`mixer.mjs <name>.hang:<mix-port>[:<room>] ...` takes the room from the name unless given. The e2e test gives it, because its streamer's name is new on each run.

| Variable            | Default                                                                |
| ------------------- | ---------------------------------------------------------------------- |
| `MIXER_CONTROL_URL` | `http://127.0.0.1:4485` (controld's internal API)                      |
| `MIXER_PAGE_URL`    | `http://127.0.0.1:5180/compositor.html`                                |
| `MIXER_CLOCK`       | unset; `1` draws the wall clock along the bottom of the mix, for tests |

It uses Playwright's Chromium from `web/node_modules` (`cd web && npm ci && npx playwright install chromium`).

## Costs and limits

- One Chromium per stream that can mix. It stays in the room while no guest is on camera, and draws and encodes only while on air. S7 measured 0.7 of a core and about 1 GB per room while on air at 720p30. Idle cost was not measured.
- The relay prefers the newest publisher. A streamer whose own feed reconnects while the mix is on air (a new SRT, WHIP or RTMP session) takes the broadcast back from the mix until the mix restarts.
- A guest who loses their connection without leaving stays in the room until LiveKit gives up on them, about 20 s, with their tile frozen. A guest who presses Leave is gone at once, and the mix ends 2 s after the last guest.
- If the mixer itself is killed without stopping cleanly, the WHIP session ends only when ICE times out, about 22 s ([services/ingest](../ingest/README.md#when-a-stream-ends)). The viewer sees the last mix frame until then.
- The mix listener has no key. It binds 127.0.0.1, so only processes on the ingest host can publish through it.
- The compositor sends at most 4 Mbps of H.264 Constrained Baseline. With `degradationPreference: "maintain-resolution"`, Chrome drops frames rather than resolution under load. The mixer logs the sent resolution, Chrome's quality limit and each camera's size when they change.
- Not tested: real cameras or networks, more than two guests, the LL-HLS packager and the transcoder across a switch, and the patch under packet loss.

On Kvant it runs as `switch-tv-mixer.service`, installed by [deploy/tv](../../deploy/tv/README.md).

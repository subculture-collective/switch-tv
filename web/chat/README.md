# Chat panel

The chat panel of the watch page (beside the video) and of the chat page
(`chat.html`, no video). The protocol it speaks is in
[deploy/chat](../../deploy/chat/README.md#client-protocol).

## In step with the video

Every message carries `received_at_ms`, when the chat service received it. The
player knows when the frame on screen was captured
([`wallClock`](../player/README.md#wall-clock)). The panel holds each message until
the frame's capture time reaches the message's server time, so a viewer 0.3 s behind
and one 3 s behind both see it beside the same picture. This includes the sender's
own messages. It checks every 50 ms ([panel.ts](panel.ts), [hold.ts](hold.ts)). A message a
moderator deletes while it is held never shows.

A message the chat service holds for a moderator's review is another matter: only its
sender has it, and the panel shows it at once, marked "waiting for review". If a
moderator approves it, it arrives in a batch with its original server time and goes
through the hold like any message; as that time has usually passed, it shows at once,
in its place by server time. If a moderator rejects it, the panel removes it
([deploy/chat](../../deploy/chat/README.md#held-for-review)).

| Situation                                                                                                                                   | What the panel does                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| No video: the chat page, no picture yet, or a broadcast that does not exist                                                                 | Shows messages as they arrive                                                                                       |
| No wall clock: the catalog has none, or it is more than an hour off, as from [OBS over WHIP](../../services/ingest/README.md#whip-from-obs) | Shows messages as they arrive, and any it was holding                                                               |
| Paused, or the picture stalls                                                                                                               | The frame's time stands still, so new messages wait, up to the cap. Play resumes at the live edge and releases them |
| The clock jumps forwards                                                                                                                    | Shows everything the picture passed, together                                                                       |
| The clock jumps backwards                                                                                                                   | Shown messages stay. Others wait for the new clock, up to the cap                                                   |
| The viewer is further behind live than the cap                                                                                              | Each message shows 15 s after it arrived, ahead of its picture                                                      |

**The cap is 15 s** (`MAX_HOLD_MS`), counted from when a message reaches the page, on
the browser's monotonic clock, so setting the viewer's clock does not change it. It
is well above the expected delay on MoQ and LL-HLS (about 3 s behind), and above the
9 s that 95% of frames stayed within on a 100 ms round trip with 5% packet loss
([spike S5](../../spikes/s5-chat-moq/README.md#against-the-video-frame-of-the-same-moment-video-playing-bbr)).
Past it, a chat that answers what was said a while ago is worse than one that runs
ahead of the picture. A message that reaches the cap takes any older held one with
it, so the order on screen is always server order.

The two times come from different hosts: ingest places frames on its clock, and the
chat service stamps messages with its own. Keep both on NTP; any difference between
them shows up one to one as chat running early or late.

## Measured

Kvant, 2026-12-04, on loopback: an ffmpeg SRT stream with the wall clock burned
into each frame, watched on the watch page while 20 messages were sent
([wallclock.spec.ts](../e2e/wallclock.spec.ts)). Six ffmpeg sessions at each SRT
receive latency. "Frame minus message" is the time burned into the frame on screen
when a message appeared, minus the message's `received_at_ms`; negative means chat
ran early.

|                                                                     | 120 ms         | 3 s            |
| ------------------------------------------------------------------- | -------------- | -------------- |
| Message shown after the server received it (median of each session) | 28–242 ms      | 3.06–3.14 s    |
| Frame minus message, all messages                                   | −166 to +24 ms | −104 to +18 ms |
| Player clock minus burned clock (median of each session)            | 39–166 ms      | 38–106 ms      |
| Frame minus message, with that clock error taken out                | 0–65 ms        | 0–65 ms        |

The panel adds the last row. The rest is the player's wall clock, which these
sessions ran ahead of the burned one, so chat runs early by as much. One other
session at 120 ms ran 282 ms ahead, and its messages appeared 219–282 ms early.
That is more than the 34–91 ms measured for
[ingest](../../services/ingest/README.md#capture-wall-clock-time); why it differs
between sessions was not examined. The latency here is added before the relay;
neither LL-HLS nor a real network was measured.

## The log

The panel mounts only the rows in view and 300 px either side of them
([virtual.ts](virtual.ts), [ChatLog.tsx](../src/components/ChatLog.tsx)), so a long
channel stays a few dozen rows of DOM. A row counts as one line high until it has
been mounted and measured, and is measured again when it changes size. The room
keeps the newest 5,000 lines.

The log follows the newest message. Scrolling up pauses it: the rows on screen stay
where they are while messages arrive, are deleted or change height around them, and
a button counts the new ones and goes back to the end, as scrolling there does.
Screen readers have new messages announced while the log follows, not while it is
paused. `ChatLog`'s `scrollToMessage(id)` pauses the log at a message that is still
loaded.

[chatlog.spec.ts](../e2e/chatlog.spec.ts) feeds a page 5,000 lines of history and
then 50 messages a second for 30 s, from a stand-in for the gateway.

## Beside a recording

The VOD page (`vod.html`, [src/vod.ts](../src/vod.ts)) plays a finished broadcast
and replays its chat ([replay.ts](replay.ts)). It connects as a guest, reads every
message the channel received from the recording's first captured frame to its
end through [`chat:replay`](../../deploy/chat/README.md#replay), and shows each
once the frame on screen was captured at or after the message's `received_at_ms`.
The frame's capture time comes from the playlist's `EXT-X-PROGRAM-DATE-TIME`,
which the recorder took from the stream's catalog clock (hls.js `playingDate`;
Safari's own player, `getStartDate()` plus the position). Seeking back removes
the messages after the new frame again. There is no 15 s cap: a recording has no
live edge to fall behind.

A recording with no clock (`started_at` null) gets no chat replay. Messages sent
while no recorder ran are in no recording.

Measured by [vod.spec.ts](../e2e/vod.spec.ts) on Kvant, 2026-12-05, in Chromium,
four runs of a 19–21 s recording: after each of three seeks the frame on screen
was 23 to 112 ms earlier than the time the playlist gives for it, and every
message showed beside the right frames, outside a 0.5 s margin.

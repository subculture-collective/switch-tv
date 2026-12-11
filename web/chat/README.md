# Chat panel

The chat panel of the watch page (beside the video) and of the chat page
(`chat.html`, no video). The protocol it speaks is in
[deploy/chat](../../deploy/chat/README.md#client-protocol).

## Names

Each row shows the sender's name in the colour chatd stamped on the message, after
a badge for a streamer, moderator or admin ([identity.ts](identity.ts),
[ChatName.tsx](../src/components/ChatName.tsx)). The fields are described in
[deploy/chat](../../deploy/chat/README.md#client-protocol).

## User cards

A click on a name, or on a `@mention`, opens the user's card
([ChatCard.tsx](../src/components/ChatCard.tsx), [card.ts](card.ts)): a modal dialog with
their name and badges and their latest messages in this channel, at most 20, newest first.
Guests can open it, on the watch page, in the pop-out and beside a recording. Escape or ×
closes it, Tab stays inside it, and the focus goes back to what had it.

A name opens its card by account ID; a mention has only the name, which the chat service
matches in any letter case. The messages come from
[`chat:card`](../../deploy/chat/README.md#client-protocol) (not the moderators' `chat:user`),
which reads the channel's replay log, so deleted and held messages are not in it, and does
not look far back on a busy day. The panel holds the card, not the row, which may leave the
DOM as the log scrolls.

## Hiding a user

The card has Hide messages, which takes the user's messages, and replies that quote them, out
of this viewer's log, live and beside a recording ([hidden.ts](hidden.ts)). Nobody else is
affected, and the user is not told. The list is by account and kept with the
[settings](#settings), so it holds in every channel; the settings panel lists the hidden users,
each with a button that shows them again. A reply names the user it quotes, not their account,
so replies are matched by that name. A hidden user's messages are still in the room's state, so
showing them again brings back what was said meanwhile.

## Moderating from the chat column

A moderator or admin (`room.moderator` in `chat:history`'s reply) gets a delete button on each
row, and in a user's card a Moderation section
([ChatModerate.tsx](../src/components/ChatModerate.tsx)). They call the same
[moderator calls](../../deploy/chat/README.md#moderation) as the
[console](../../deploy/chat/README.md#moderator-console), so every action is in the audit log.
The service checks the role on each call, so a viewer who found the buttons would get a 403.

- **Delete** takes no confirmation. The message stays on every screen that had it as a
  placeholder: moderators keep its text, struck through and marked "(deleted)"; everyone else
  sees "message deleted". It does not come back after a reload, as history leaves deleted
  messages out. A placeholder is a row that changes height, so a paused log does not move. Quotes
  of it empty, as before. A message deleted while held for the picture never shows, and a
  rejected or held message is removed, not marked.
- **Time out** has presets of 1 minute, 10 minutes, 1 hour and 1 day, which act at once, and a
  custom length of whole minutes, hours or days, up to the service's 14 days
  ([moderation.ts](../src/moderation.ts)).
- **Ban** asks "Ban X from this channel?" first. **Unban**, or **Lift time-out** when only a
  time-out is on, lifts both.
- The card reads the user's standing from `chat:user`'s actions for this channel, so it shows
  what the audit log holds. There is nothing to do to yourself, as the service refuses it.

## Replies

A signed-in viewer's rows have a reply button; the send box then says who is being
answered, until the message is sent, × or Escape. A refused reply stays in the box.
A reply quotes the other message on one line, and a click on the quote scrolls to it
if the log still has it ([ChatReply.tsx](../src/components/ChatReply.tsx)).

## What a row shows

The page reads each message's `text` itself and renders it as text, never as HTML
([tokens.ts](tokens.ts)): `http` and `https` addresses become links, and `@name` is a
mention when no letter, digit, `_` or `@` comes before it, so an email address is not
one. `:fire:` and other known shortcodes become the emoji, and unknown ones stay as
typed. A message that mentions the signed-in viewer by name, in any letter case, replies to
them, or holds one of their [highlight words](#settings) is highlighted
([attention.ts](attention.ts)), live and beside a recording. A guest has no mentions, only
words, and the viewer's own messages get none.

## Link previews

Resting the pointer on a link, reaching it with the keyboard, or holding a finger on it,
opens a card with the page's title, description and image
([ChatPreview.tsx](../src/components/ChatPreview.tsx), [preview.ts](preview.ts)). Escape,
moving away or a press elsewhere closes it. Nothing is loaded before that, each link is
asked for once, and [controld fetches it](../../control/README.md#link-previews), so this
browser contacts no site the viewer has not opened. A guest gets no previews.

## Settings

The settings button in the chat's header (on the watch page, and on `chat.html`) opens a panel
([ChatSettings.tsx](../src/components/ChatSettings.tsx)) with the text size, timestamps, compact
rows, alternating row backgrounds, name colours, highlight words and the list of hidden
users. They are saved in `localStorage` under `zaal-chat-settings`, so they follow the viewer to
every channel and every tab, and the log applies them as classes
([settings.ts](settings.ts)). The defaults are the log as it was, with name colours on. A
highlight word is a whole word or phrase, in any letter case, 30 at most. Alternating
backgrounds follow the order lines came in, not their place on screen, so that the stripes do not
move as rows leave the DOM.

## Channel emotes

A whole word that is the code of one of the channel's
[emotes](../../control/README.md#emotes), in the same letter case, shows as its image at
text height, with the code as alternative text and tooltip: `Kappa!` does, `Kappa123`
does not. The page reads the list of the channel it opens ([emotes.ts](emotes.ts)), so
emotes uploaded later show after a reload. An image that does not load shows as its code,
and a viewer who asks for reduced motion sees the first frame of an animated one
([ChatEmote.tsx](../src/components/ChatEmote.tsx)).

## Emoji

[emoji-data.ts](emoji-data.ts) is the catalogue: every emoji with its Unicode name,
group, shortcodes and CLDR keywords, without skin-tone variants. Unicode defines no
shortcodes, so they are GitHub's ([gemoji](https://github.com/github/gemoji)) and then
each name as `like_this`. Regenerate it, after changing the versions in the script, with:

```sh
node scripts/generate-emoji.mjs
```

It is about 50 KB gzipped, so [emoji.ts](emoji.ts) fetches it only when a message holds
something that looks like a shortcode.

## The picker

The button beside the send box opens a panel over the log: the channel's emotes, the
viewer's recent picks and the emoji groups, with a search ([ChatPicker.tsx](../src/components/ChatPicker.tsx)).
The search ranks a whole code first, then the start of a code, then the start of a word of
an emoji's name or one of its keywords, then the middle of a code, and every word of the query
has to match ([search.ts](search.ts)). A pick goes into the box at the cursor
([insert.ts](insert.ts)); an emote's code is kept a word of its own, with a space either side.
A pick that would take the message past 500 characters is refused and the panel says so.
A click, or Enter, closes the panel and returns the focus to the box; Shift keeps it open for
more. Escape closes it too. The arrow keys move between picks, and Down from the search goes to
the first. The 24 latest picks are kept in `localStorage` (`zaal-chat-recent`,
[recent.ts](recent.ts)), for every channel; a pick whose emote the channel does not have is
not shown. The catalogue is fetched when the panel is first opened.

## Completion

The send box suggests as the viewer types, above the box ([complete.ts](complete.ts),
[ChatSuggest.tsx](../src/components/ChatSuggest.tsx)):

| Typed                                    | Suggests                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `@` and any letters, none included       | Those who spoke in the log, the latest speaker first, never the viewer                     |
| `:` and 2 or more characters             | Emoji, ranked as in the picker; the emoji replaces the word, the shortcode shows beside it |
| A bare word of 2 to 25 letters or digits | Channel emotes whose code starts with it, in any letter case                               |

Only at the end of a word, and a bare word only after a space or at the start, so a link, an
email address or `10:30` suggests nothing. Typing starts it; a recalled or sent message, a
cursor that leaves the word, a lost focus or Escape ends it. Tab accepts the first suggestion
(Shift+Tab and Tab with nothing offered still move the focus). Down and Up choose, and Enter
accepts the chosen one. A completion never sends. It puts a space after it, unless one follows,
and is not made if the text would pass 500 characters.

After `@` and `:` the first suggestion is chosen at once, since the viewer typed the sign to
ask, and Enter accepts it. **A bare word's suggestions are only offered**: none is chosen until
the viewer presses Down or Tab, so Enter sends an ordinary word such as `hello` or `Pog` as typed
and never swaps it for `PogChamp`. The box is an
[ARIA combobox](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/): the focus stays in it, the
list is a `listbox` of `option`s followed by `aria-activedescendant`, and a polite live region
says how many there are. The emoji catalogue is fetched when the first `:` completion asks for it.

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
paused. A click on a reply's quote pauses the log at the quoted message, if it is out of
view and still loaded.

[chatlog.spec.ts](../e2e/chatlog.spec.ts) feeds a page 5,000 lines of history and
then 50 messages a second for 30 s, from a stand-in for the gateway.

## Overlay for OBS

`overlay.html?broadcast=<name>.hang` ([src/overlay.ts](../src/overlay.ts)) shows a stream's
chat for an OBS browser source: a transparent page, no send box or controls, the newest
message at the bottom. It reads as a guest and never asks for a token, so a streamer who is
signed in to the same browser is not signed in to it. Names and badges look as in the panel,
with emoji and the channel's emotes, in the dark theme's colours: the overlay sits on video,
whatever theme the viewer has. Text and badges have a black outline so they read over any
picture; links and mentions are plain text.

| Parameter   | Meaning                                                              | Default | Limits      |
| ----------- | -------------------------------------------------------------------- | ------- | ----------- |
| `broadcast` | The stream, as on the watch page                                     | none    |             |
| `size`      | Text size in pixels                                                  | 24      | 12 to 120   |
| `fade`      | Seconds after a message shows until it fades out; 0 or none is never | none    | 1 to 3600 s |

A value that is not a number is the default, and one out of range is moved to the nearest
limit ([overlay.ts](overlay.ts)). With no `broadcast`, or one that is no stream name, the page
says so, as the streamer sees it only in OBS. The chat service accepts any well-formed name, so
a typo that is still one shows an empty chat.

- Messages show as they arrive. There is no video to hold them for
  ([the panel does](#in-step-with-the-video)).
- A deleted message goes at once. A message held for review is its sender's alone, so the
  overlay never has one. A reply shows as a plain message, without its quote.
- The overlay keeps the messages that fit: when a new one needs room, the oldest leave at the
  top, and do not come back if the source is made taller. With `fade`, a message fades after
  that many seconds from when the overlay first showed it, so the history that shows when the
  page opens fades too.

**Size.** React and react-dom alone are about 67 KB gzipped, over the 60 KB budget before
a line of the overlay, so the overlay is plain DOM on the same modules as the panel
([room.ts](room.ts), [tokens.ts](tokens.ts), [identity.ts](identity.ts)). Text is only ever
set as text, never as HTML. `make check-web` runs [`npm run budget`](../scripts/check-budget.mjs),
which builds the pages and fails if the overlay's JavaScript at start is over 60 KB gzipped: the
scripts the HTML names and what they import, each gzipped on its own (30 KB on 2026-12-11;
the chat page's is 101 KB). The emoji catalogue (about 50 KB) is fetched only when a message
holds a `:shortcode:`, so it is not counted.

[overlay.spec.ts](../e2e/overlay.spec.ts) checks the page against the stack.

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

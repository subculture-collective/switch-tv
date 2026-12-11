# Chat

Each stream has a chat channel. Clients hold one WebSocket to a Centrifugo
gateway, and the [Go chat service](../../control/chat) handles what they send.
Signed-in users send; anyone can read.

```
client ⇄ Centrifugo gateway ── send, history, moderation (HTTP proxy) ──► chat service
              ▲                                                               │
              ├────────────────── NATS subject chat.<stream> ◄────────────────┤
              │                                                               │
        (live only)       JetStream: messages and deletions (history) ◄───────┤
                          JetStream: every message for 30 days (replay) ◄─────┤
                          JetStream: each user's messages, audit log ◄────────┤
                          JetStream key-value: bans, time-outs, slow mode,  ◄─┘
                            link rules, messages held for review
```

Every message passes the chat service's checks before anyone else sees it. The
service stamps it with the time it received it, logs it in JetStream for
history, and publishes it, [in a batch](#batching-and-sampling) with the
channel's others, on the subject every gateway with a subscriber listens to. The
gateways use Centrifugo's NATS broker in raw mode, which keeps no history of its
own, so history comes from JetStream.

## Run

```sh
make chat     # nats-server, the chat service and one gateway
make control  # in a second terminal: accounts, which issue chat tokens
make dev      # in a third: the web app
```

Sign up at <http://localhost:5180/account.html> (see
[control](../../control/README.md)), then open <http://localhost:5180/>, the watch
page with chat beside the video, or <http://localhost:5180/chat.html>, chat alone.
`?broadcast=live.hang` picks another stream's channel; the default is `test.hang`.
Without a session, or on `127.0.0.1`, which does not get the `localhost` cookie,
the pages only read. Everything listens on 127.0.0.1.

| Variable | Default |
|---|---|
| `CHAT_NATS_PORT` | `4486` |
| `CHAT_GATEWAY_PORT` (WebSocket clients) | `4487` |
| `CHAT_SERVICE_PORT` (gateways only) | `4488` |
| `WEB_PORT` (web app allowed to connect) | `5180` |
| `CHAT_DATA_DIR` (JetStream storage) | `.tools/chat/<nats port>` |
| `CHAT_TOKEN_SECRET` (also read by controld) | made once by `scripts/chat-secret.sh`, kept in `.tools/chat/token-secret` |
| `NATS_SERVER_BIN`, `CENTRIFUGO_BIN` | `.tools/bin/nats-server`, `.tools/bin/centrifugo` |
| `CHAT_GATEWAY_METRICS_ADDR` (Centrifugo's internal address; `/metrics` and `/health` move there) | unset: both on the client port |

If you change `CHAT_GATEWAY_PORT`, start the web app with
`VITE_CHAT_URL=ws://127.0.0.1:<port>/connection/websocket`.

The chat service reads these, from `make chat` too:

| Variable | Meaning | Default |
|---|---|---|
| `CHAT_BLOCKLIST` | File of blocked words and phrases, one per line; `#` starts a comment | none |
| `CHAT_USER_INTERVAL`, `CHAT_USER_BURST` | Per-user rate limit: a burst of messages, then one every interval | `1s`, `5` |
| `CHAT_BATCH_INTERVAL` | How often clients get new messages, `100ms` to `250ms` | `150ms` |
| `CHAT_BATCH_RATE` | Messages a second a channel delivers live before sampling | `30` |
| `CHAT_ADDR` | Listen address | `127.0.0.1:4488` |
| `NATS_URL` | NATS server | `nats://127.0.0.1:4486` |
| `CHAT_METRICS_ADDR` | Address that serves Prometheus metrics at `/metrics`: calls by method and result (`switchtv_chat_calls_total`) | none |

Centrifugo's Prometheus metrics are on (`centrifugo.json`). Outside development,
give it an internal address so `/metrics` is not on the port clients reach. See
[deploy/monitoring](../../deploy/monitoring/README.md).

## Identity

A signed-in user connects with a [connection token](https://centrifugal.dev/docs/server/authentication)
from controld's `GET /api/chat/token`: a JWT signed with `CHAT_TOKEN_SECRET`
(HS256) whose `sub` is the account ID and whose `meta` holds the display name and
role. The gateway verifies it and passes both to the chat service; other clients
never see the token. A token lasts 5 minutes and clients fetch a new one before
it expires, so signing out or changing a role reaches chat within 5 minutes.

A client without a token is a **guest**: it can subscribe and read history, and
cannot send. Guests have no name, so a ban cannot be dodged by picking another.

## Client protocol

Use any [Centrifugo client SDK](https://centrifugal.dev/docs/transports/client_sdk)
against `ws://<gateway>/connection/websocket`.

1. Connect with the token, and give the SDK a function that fetches a new one.
   Connect without a token to read as a guest.
2. Subscribe to `chat:<stream>`, for example `chat:test.hang`. A stream name is
   up to 100 characters: words of letters, digits, `_` and `-`, joined by dots.
3. Once subscribed, call `chat:history` with `{"channel": "chat:test.hang"}`. The
   reply is `{"messages": [...], "deleted": [...], "pending": [...], "room": {...}}`:
   the channel's last 50 messages from the past 24 hours, oldest first, the IDs
   of up to 500 messages deleted or rejected in that time, the caller's own
   messages that [wait for review](#held-for-review), and the room's rules as
   the caller meets them. Call it again after a reconnect, and remove the
   deleted ones from the screen. A message can arrive both live and in history,
   so drop repeats by `id`. `room` is
   `{"slow_seconds", "hold_links", "user_id", "moderator", "banned", "timeout_ms", "slow_wait_ms"}`:
   slow mode and the link rule, the caller's account ID (empty for a guest) to
   match live `timeout`, `ban` and `unban` actions with, whether the caller is a
   moderator, and how long the caller's time-out and slow-mode wait have left,
   in milliseconds from the reply, as the client's clock may differ.
4. Send with `chat:send` and `{"channel": "chat:test.hang", "text": "hi"}`. Text
   is one line of 1 to 500 characters. The reply is the stored message; show it
   from there, as a busy channel's batch may leave it out. To
   [reply](#replies) to a message, add `"reply_to": "<its id>"`. If the reply has
   `"pending": true`, the message waits for review and nobody else has it yet.
   Clients cannot publish to a channel directly.
5. To play chat back beside a recording, call `chat:replay` with
   `{"channel": "chat:test.hang", "from_ms": …, "to_ms": …}` (Unix
   milliseconds, at most 48 hours apart). Anyone may call it, without
   subscribing. The reply is `{"messages": [...], "next": N}`: up to 1,000
   messages received in that time, in the order they were logged, without
   deleted ones. While `next` is there, call again with `"after": N` for the rest.
   See [Replay](#replay).
6. To show a user's card, call `chat:card` with `{"channel": "chat:test.hang",
   "user_id": …}`, or with `"name"` instead for a mention, which matches in any
   letter case. Anyone may call it. The reply is `{"user_id", "messages"}`: the
   user's latest 20 messages in the channel, newest first, and the account they
   came from, empty if none was found. It looks only through the replay log's
   latest 2,000 messages (of all channels), so it does not reach far back on a
   busy day, and it leaves out deleted and held messages. It has the same rate
   limit as sending, counted apart: per account, and for a guest per
   connection. Over it, the call gets 429. `chat:user` is for moderators and
   stays as it is.

A publication on the channel has a `type`: `batch`, or a
[moderator's action](#moderation). A batch:

```json
{ "type": "batch", "channel": "chat:test.hang", "messages": [ … ], "dropped": 0 }
```

`messages` are oldest first, and may be empty; `dropped` is how many messages
were left out of this batch. A message, in a batch, in history and in the reply
to `chat:send`:

```json
{
  "id": "KNLBV4WQGEHL2Q6KJZ2M3SGE5Q",
  "channel": "chat:test.hang",
  "user_id": "0b7f6a52-4f0e-4f8e-9d3c-1f2a7c9d8e10",
  "user": "ann",
  "text": "hi",
  "color": "teal",
  "badges": ["moderator"],
  "received_at_ms": 1796431475952,
  "reply": { "id": "7QF3C6V2WJ5XKAH4D9MZPT2YRB", "user": "bob", "text": "who is here?" }
}
```

The chat service stamps `color` and `badges` on every message. `color` is the
name of the sender's name colour, picked from their account ID, so it is the same
on every page: `red`, `orange`, `gold`, `green`, `teal`, `cyan`, `blue`,
`indigo`, `purple` or `pink`. It is a name, not a value, because no one value
reads on both light and dark backgrounds; each theme in
[zaal.css](../../web/src/styles/zaal.css) has its own `--name-<color>`, at least
4.5:1 on the chat's backgrounds. `badges` is the sender's role in their chat token
when they sent it, `["streamer"]`, `["moderator"]` or `["admin"]`, or `[]`.
Messages logged before chat stamped these come back from history and replay with
their colour and no badges.

`received_at_ms` is when the chat service received the message, in Unix
milliseconds. A held message keeps it when a moderator approves it. The watch page holds each message until the video frame of that
moment is on screen ([web/chat](../../web/chat/README.md#in-step-with-the-video)).

A refused call gets an error that only the caller sees, with a reason to show:

| Code | Why |
|---|---|
| 400 | Invalid channel, text or argument |
| 401 | Guests cannot send |
| 403 | Only moderators can do that |
| 404 | No such message is waiting for review; or the message a reply answers is unknown, deleted or in another channel |
| 422 | The message contains a blocked term |
| 423 | Banned from the channel, or timed out |
| 429 | Rate limit or slow mode; the reason says how long to wait |

## Replies

A message sent with `reply_to` carries `reply`: the other message's `id`, its
sender's name (`user`) and the first 80 characters of its `text`, with `…` after
them if there was more. Other messages have no `reply`. The chat service takes
these from its [replay log](#replay), not from the client, so any message of the
channel from the past 30 days can be answered, however many came after it. A
message that is deleted or still held for review cannot.

A reply stores its own copy of the quote. Once the message is deleted, history
and replay give the quote an empty `text`, and clients empty the quotes on their
screens. The copies stay in the logs until the replies themselves age out or are
deleted.

## Replay

Every message is also logged in the JetStream stream `CHAT_REPLAY`, on its own
subject (`chatreplay.<stream>.<id>`), for 30 days (`ReplayAge`) up to 4 GiB; the
oldest go first. The [VOD page](../../web/chat/README.md#beside-a-recording)
reads a recording's stretch of it with `chat:replay`. Deleting a message erases
it here too, found by its subject, so the channel need not be read. A message
held for review is logged when a moderator approves it, with its first
`received_at_ms`: a replay finds it if the approval came within an hour of the
end of the stretch asked for. Rejected messages are never logged.

A message is published even if its replay copy fails. JetStream keeps an entry
in memory for each subject, so a busy month costs some memory in nats-server;
this was not measured.

## Batching and sampling

The chat service publishes a channel's new messages as one batch every 150 ms
while there are any (`CHAT_BATCH_INTERVAL`), so each client gets at most that
many publications however busy the channel is.

A channel delivers up to 30 messages a second live (`CHAT_BATCH_RATE`), and up
to 30 at once after a quiet second. Over that, each batch carries a random
sample, in order, and the count of the rest in `dropped`. Everyone gets the same
sample. Left-out messages are logged like any other, so history has them, and
moderators' actions are never batched or dropped.

Batches and sampling are per chat service instance: with several, a channel
could deliver the rate from each. Sharding channels across instances is still to
do.

## Moderation

Accounts with the `moderator` or `admin` role can act in every channel. Each
call takes the `channel`; the reply is the action, which is also published on the
channel.

| Call | Other arguments | Effect | Published `type` and fields |
|---|---|---|---|
| `chat:delete` | `id`, optionally `user_id` | Removes the message from screens and history, and erases it from the channel's log and the user's | `delete`, `id`, and `user_id` if the service found the message |
| `chat:timeout` | `user_id`, `seconds` (1 to 1209600) | The user cannot send in the channel until then | `timeout`, `user_id`, `until_ms` |
| `chat:ban` | `user_id` | The user cannot send in the channel | `ban`, `user_id` |
| `chat:unban` | `user_id` | Lifts a ban and a time-out | `unban`, `user_id` |
| `chat:slow` | `seconds` (0 to 600; 0 is off) | Everyone but moderators waits that long between messages in the channel | `slow`, `slow_seconds` |
| `chat:links` | `hold` (`true` or `false`) | Holds, or stops holding, messages with links for review | `links`, `hold_links` |
| `chat:approve` | `id` | Sends a held message to everyone | `approve`, `id`, `user_id` |
| `chat:reject` | `id` | Drops a held message; history lists it as deleted | `reject`, `id`, `user_id` |

Every action has `channel` and `at_ms` too. Each one is written to the
[audit log](#audit-log) and to the service's log, with the moderator's and the
user's account IDs.

A deletion finds the message's user in the channel's log. For a message the
channel's log no longer holds, `user_id` lets it find the user's copy; the
[console](#moderator-console) always sends it.

Limits, in the order a message meets them:

1. **Per-user rate limit**, across all channels and connections, for every role.
   An attempt it refuses is not counted.
2. **Ban or time-out** in the channel.
3. **Blocklist**, for every role. A term matches whole words, ignoring case,
   punctuation, full-width and other compatibility letters, and invisible
   characters. Look-alike letters from other alphabets get past it.
4. **Slow mode**, which moderators skip.
5. **Review**: the link rule, then the classifier. Moderators skip both. See
   [Held for review](#held-for-review).

Bans, time-outs and slow mode are kept in NATS and survive restarts. The rate
limit and the last send times for slow mode are kept in the chat service's
memory, so each instance counts on its own.

A deleted message is erased from the logs, and clients remove it, but whoever
received it may keep a copy.

### Held for review

A message is held instead of sent when:

- the channel holds links (`chat:links`) and the message has one: a URL, a
  `www.` address, a host name that ends in a common top-level domain, such as
  `example.com`, or one spaced out as `example . com` or `example dot com`.
  Full-width letters and invisible characters do not hide a link. Both lists of
  domains are in [review.go](../../control/chat/review.go). A host name with
  another ending, or spaced on one side only (`example .com`), gets past;
  phrases such as "the dot com boom" are held.
- a classifier scores it above the hold score. The chat service takes any Go
  value with a `Score(ctx, message)` method (`chat.Config.Classifier`); chatd
  runs without one. If the classifier returns an error, or no score within the
  timeout (200 ms by default), the message is sent, and
  `switchtv_chat_classified_total{result="failed"}` counts it. The hold score is
  0.8 by default.

The sender gets the message back with `"pending": true`, and in the `pending`
list of `chat:history` until a moderator decides. Nobody else gets it, live or in
history, and it is not in the sender's messages that `chat:user` lists.
`chat:delete` on a held message takes it out of the queue and the sender's
pending list.

A held message waits in the key-value bucket `CHAT_PENDING` for up to 24 hours,
then is dropped. When a moderator approves it, it goes out in the next batch
with its original `received_at_ms`, so clients place it where it was sent. The
watch page shows it at once, as the video has passed that time. When a
moderator rejects it, the service records it as deleted and publishes `reject`;
the sender's screen drops it. Only one decision counts: a second moderator gets
404. Both decisions go to the audit log, against the sender.

## Moderator console

`/moderate.html?broadcast=NAME` is the moderators' page for one stream's chat
([web/src/components/Moderate.tsx](../../web/src/components/Moderate.tsx)). It shows the channel's
messages as they arrive, without holding them for the video. Each message has a
Delete button, and its sender's name opens that user's recent messages and the
actions against them, with Time out, Ban and Unban for this channel. A form sets
slow mode, and a checkbox the link rule. Messages held for review are listed
with Approve and Reject; the list is read every 3 seconds, because viewers are
not told that a message was held. Admins also see the audit log, newest first,
with an Older button.

The chat column on the watch page and the pop-out chat gives moderators the same calls
(delete on each message; time out, ban and unban in a user's card), see
[web/chat](../../web/chat/README.md#moderating-from-the-chat-column).

The page asks controld for the signed-in user's role and shows nothing to other
roles. The chat service checks the role again on every call:

| Call | Arguments | Who | Reply |
|---|---|---|---|
| `chat:pending` | none | moderators and admins | `messages`: the channel's held messages, oldest first, each with `reason` (`link` or `classifier`) and `score` if the classifier held it; `hold_links`: whether the link rule is on |
| `chat:user` | `user_id` | moderators and admins | `user_id`; `messages`: the user's last 50 in any channel from the past 24 hours, newest first; `actions`: the last 50 actions against them, newest first |
| `chat:audit` | `before`, optional | admins | `actions`: 100 entries of the audit log, newest first, all older than `before` if given; `before`: the value for the next older page, missing on the last |

### Audit log

Every moderator action is an entry in the JetStream stream `CHAT_AUDIT`: the
action's fields as published, `moderator_id` and `moderator` (who), `at_ms`
(when), `user` (the target's display name, if the service has a message of
theirs) and `seq`, its place in the log. Entries are kept for a year, up to
1 GiB; the oldest go first. The action happens before its entry is written: if
writing fails, the moderator gets an error and the service's log still has the
action.

Each user's messages are copied to the stream `CHAT_USERS` (50 per user, 24
hours), which `chat:user` reads. A message is published even if its copy fails.

## Load test

```sh
make load-chat
```

It runs the pinned nats-server, the chat service and two gateways, connects
1,000 clients to one channel (100 accounts that send, 900 guests), sends 50
messages a second for a minute with the default limits, and times each delivery
from the sender's call to each client's receipt. It fails if any takes more than
500 ms, or if a client's delivered and dropped counts do not add up to what was
sent. All of it runs on one machine over loopback, and it uses the same ports as
the tests (`CHAT_TEST_PORT`).

## Pinned versions

The latest stable releases on 2026-12-04. `scripts/install-chat.sh` downloads the
release binaries and checks their SHA-256 sums.

| Component | Version | Pinned in |
|---|---|---|
| nats-server | 2.15.3 | `scripts/install-chat.sh` |
| Centrifugo | 6.10.4 | `scripts/install-chat.sh` |
| `nats.go` (chat service) | 1.56.0 | `control/go.mod` |
| `centrifuge-go` (integration test client) | 0.13.0 | `control/go.mod` |
| `centrifuge` (web client) | 5.8.0 | `web/package.json` |

## Test

`make check` runs the integration tests in `control/chat`: pinned nats-server,
the chat service and two gateways with this directory's `centrifugo.json`, and
WebSocket clients on both. They check that messages cross between the gateways
within 500 ms, carry the receive time, and come back as history; each moderator
action and limit; what the console reads; holding, approving and rejecting
messages, and a classifier that holds, fails or does not answer; and batching
and sampling in a busy channel. They use free ports, or four from `CHAT_TEST_PORT`
up. `make e2e` signs up accounts and repeats the two-browser case, a guest and a
deletion on the chat page, with the chat stack on ports 4499–4501
(`E2E_CHAT_PORT`). Its console test takes each action from the console, checks
that viewers cannot open it or call its methods, and reads the audit log as an
admin. A second console test turns the link rule on, checks that only the
sender sees a held message, also after a reload, and approves and rejects one
([moderate.spec.ts](../../web/e2e/moderate.spec.ts)).

## Before this leaves a development machine

- The chat service believes the user and role in each request. Only the gateways
  may be able to reach its port.
- NATS has no authentication here. Anyone who can reach it can publish messages
  the chat service never saw, and lift bans.
- Give controld and the gateways their own random `CHAT_TOKEN_SECRET` of at
  least 32 bytes (`CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY` on a gateway), and
  set the gateway's allowed origins and endpoints for the real hosts.
- A role change reaches the console and its calls within 5 minutes, when the
  chat token is renewed ([Identity](#identity)).

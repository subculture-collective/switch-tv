# Spike S5: chat as a MoQ track

Issue #25 (A7). Run on 2026-12-04 on Kvant, between two network namespaces, with `tc netem`.

Question: can a chat track published next to the video reach MoQ viewers with lower delay than the WebSocket path, and how do moderation deletes and late joiners work on it?

## Decision

**Keep chat on the WebSocket. Do not add a MoQ chat track now.**

| | Finding |
|---|---|
| Delay without loss | The same. MoQ was 1 ms behind the WebSocket at the median |
| Delay with packet loss | MoQ has a shorter tail: at 50 ms delay and 3% loss, p95 90 ms against 151 ms, p99 187 against 352 |
| What the viewer sees | No difference. Chat is meant to wait for its video frame, and at least 99% of WebSocket messages arrived before that frame was on screen. At most 0.3% arrived more than 500 ms after it |
| Late joiners | Works, but joining was slower over MoQ: the last 50 messages after 0.64 s against 0.41 s at 100 ms round trip, 1.9 s against 1.2 s at 300 ms |
| Moderation deletes | A delete reaches live viewers as a record. Relays cannot be told to forget: on two of the layouts a new subscriber could still fetch the deleted text |
| Cost | A new publisher service in Rust, delete handling in every client that the WebSocket path does not need, and relay tokens that let only that service publish chat |

The faster tail is real but happens while the viewer is still waiting for the picture. The other reason to want a MoQ track, that MoQ viewers could drop their WebSocket connection and gateways would only serve senders and LL-HLS viewers, is a scale and cost question that this spike did not measure. Revisit S5 if gateway connections become a significant cost, or if a feature needs messages sooner than the video.

Reactions were not built or measured separately.

## What moq-dev already offers

- `@moq/json` publishes JSON over a track in three modes: `Stream` (a log in one group), `Window` (a bounded run of records that a joiner can read from the newest group) and `Snapshot` (one value, updated with merge patches). Version 0.4.3 is already installed in `web/`, as a dependency of `@moq/watch` 0.6.6.
- `@moq/room` 0.2.1 (npm, not a dependency here) has a ready chat track: a `Window` of plain strings kept for 10 s, with the sender taken from the broadcast. It has no delete. It gives the track priority 10 and subscribes without one, both below video.
- The Rust `moq-json` crate (0.5.8 at the pinned revision) has the same three modes. Its `Window` and `Snapshot` output was read here by the JavaScript consumers of 0.4.3 over `moq-lite-06`.
- The hang catalog has a `json` section that lists data tracks, and an entry can point at a track in another broadcast. This spike did not use it.
- The chat service is Go. moq-dev has Go bindings over its FFI library (`go/`), which were not tried.

## What was built

```
                                  ┌─► Centrifugo ──── WebSocket ────────────┐
sender ─ WebSocket ─► chat service ─► NATS chat.<stream>                    ├─► one viewer page
                                  └─► s5-chat-bridge ─► moq-relay ─ QUIC ───┘
                    moq publisher (video) ──────────────► moq-relay ─ same session
```

- [bridge/](bridge/src/main.rs) subscribes to the NATS subject the gateways subscribe to, so both paths branch at the chat service's one publish. Production code is unchanged.
- It publishes broadcast `s5.chat`, separate from the video broadcast, which belongs to the ingest `moq` process. A viewer reads both over one relay session.
- [page/](page/main.ts) reads the chat on both paths at once and, on the same MoQ session, plays the video with `@moq/watch`.

| Track | Layout |
|---|---|
| `log` | One group, so one QUIC stream, per record. A delete is a record |
| `window` | `moq-json` window of the last 50 records, a new group every 50 edits |
| `state` | `moq-json` snapshot of the last 50 messages keyed by id; a delete removes the key and starts a new group. Superseded groups served for up to 600 s |
| `statenow` | The same, serving no superseded group (the moq default maximum age of zero) |

`log` and `window` also serve superseded groups for up to 600 s.

The tracks the delay runs read were `log` and `window`.

## Method

[run.sh](run.sh) creates unprivileged namespaces as in [spike S1 part 3](../s1-impairment/README.md): relay, publishers, NATS, chat service, gateway and bridge on one side, the browser on the other, `tc netem` on both ends of the link. Segmentation offload is off, so netem delays and drops single packets of TCP and QUIC alike. netem's counters showed 1.02%, 3.01% and 5.00% dropped in the loss cells. `base` has no netem and stands for loopback.

- Components: moq-relay and `moq` at moq-dev `650aae7`, `@moq/net` 0.4.8, `@moq/watch` 0.6.6, Centrifugo 6.10.4, nats-server 2.15.3, Chromium 156.0.8078.4 headless.
- Video: S1's test publisher, 720p30 at 3 Mbps, with the wall clock drawn into each frame; muted, so no audio is downloaded.
- Chat: 10 messages a second of about 200 bytes of JSON, sent over the WebSocket from the server side, so sending is never impaired.
- **Delay** is the time a message first reached the page minus the chat service's `received_at_ms`. All processes share one clock. Each run measures 60 s, and each row pools 3 runs, about 1800 messages.
- **Against the video**: for each message, the page notes when the first frame captured at or after `received_at_ms` appeared. A message that arrived later than that is "after its frame". The player does not hold chat yet; this is what holding it would have had to work with. Messages whose frame had not appeared 5 s after a run's window closed are left out of that comparison.

## Results

2026-12-04. All times are milliseconds. TCP used the host's BBR unless stated. netem applies to each direction, so "50 ms" is a 100 ms round trip.

### Delivery delay, video playing (p50 / p95 / p99)

| netem | MoQ track | WebSocket | MoQ | MoQ arrived first |
|---|---|---|---|---|
| none | log | 0 / 2 / 5 | 1 / 4 / 10 | 0% |
| 50 ms | log | 51 / 52 / 54 | 52 / 54 / 58 | 0% |
| 150 ms | log | 151 / 154 / 165 | 152 / 160 / 179 | 0.3% |
| 50 ms ± 20 ms, in order | log | 58 / 69 / 70 | 62 / 70 / 71 | 0.3% |
| 50 ms, 1% loss | log | 51 / 57 / 241 | 51 / 57 / 113 | 3% |
| 50 ms, 3% loss | log | 50 / 151 / 352 | 55 / 90 / 187 | 10% |
| 50 ms, 5% loss | log | 51 / 224 / 372 | 62 / 174 / 226 | 14% |
| 50 ms, 1% loss | window | 51 / 54 / 152 | 51 / 54 / 109 | 3% |
| 50 ms, 3% loss | window | 51 / 151 / 296 | 51 / 82 / 174 | 10% |
| 50 ms, 5% loss | window | 50 / 233 / 367 | 62 / 191 / 283 | 16% |
| 50 ms, 4 Mbps limit | log | 63 / 96 / 110 | 64 / 98 / 112 | 0.1% |
| 50 ms, 2.5 Mbps limit | log | 61 / 157 / 172 | 67 / 162 / 177 | 0% |
| 50 ms, 4 Mbps limit | window | 62 / 88 / 105 | 64 / 91 / 109 | 0% |
| 50 ms, 2.5 Mbps limit | window | 61 / 157 / 176 | 67 / 163 / 184 | 0.1% |

"Arrived first" is the share of messages MoQ delivered at least a millisecond earlier. The bandwidth limits have a 200-packet queue. 2.5 Mbps is below the video bitrate.

Neither path lost a message in any of these runs, or in the two tables below (45,097 messages in 75 runs).

### Without video, and with CUBIC for TCP (log track)

| netem | Video | TCP | WebSocket | MoQ |
|---|---|---|---|---|
| 50 ms | no | BBR | 50 / 51 / 53 | 51 / 53 / 57 |
| 50 ms, 1% loss | no | BBR | 51 / 53 / 233 | 51 / 53 / 179 |
| 50 ms, 3% loss | no | BBR | 51 / 151 / 328 | 51 / 60 / 246 |
| 50 ms, 5% loss | no | BBR | 51 / 206 / 308 | 51 / 56 / 267 |
| 150 ms | yes | CUBIC | 150 / 152 / 153 | 151 / 153 / 155 |
| 50 ms, 1% loss | yes | CUBIC | 50 / 53 / 151 | 51 / 53 / 69 |
| 50 ms, 3% loss | yes | CUBIC | 50 / 150 / 267 | 56 / 91 / 184 |
| 50 ms, 5% loss | yes | CUBIC | 50 / 220 / 349 | 62 / 120 / 220 |

Sharing the session with the video costs MoQ chat some of its advantage under loss: at 5% loss its p95 is 56 ms alone and 174 ms beside the video.

### Against the video frame of the same moment (video playing, BBR)

| netem | Video frame shown, p50 / p95 after `received_at_ms` | After its frame: WebSocket / MoQ `log` | More than 500 ms after: WebSocket / MoQ |
|---|---|---|---|
| none | 151 / 168 | 0% / 0% | 0% / 0% |
| 50 ms | 303 / 322 | 0% / 0% | 0% / 0% |
| 150 ms | 657 / 674 | 0% / 0% | 0% / 0% |
| 50 ms, 1% loss | 308 / 324 | 0.2% / 0% | 0% / 0% |
| 50 ms, 3% loss | 774 / 1981 | 0.4% / 0% | 0% / 0% |
| 50 ms, 5% loss | 1520 / 9003 | 0% / 0% | 0% / 0% |
| 50 ms, 2.5 Mbps limit | 475 / 702 | 0% / 0% | 0% / 0% |

The video is always further behind than the chat, by about 150 ms even on loopback with no transcoder in the path. Loss delays the video far more than either chat path.

### Two settings that decide whether a MoQ chat works at all

**Priority.** Higher subscription priorities are sent first, and hang subscribes video at 60. The runs above subscribed chat at 70. Subscribed at 10, chat waits behind the video. `@moq/room` 0.2.1 subscribes its chat at the default, 0:

| netem | Chat priority | MoQ p50 / p95 / p99 | WebSocket p50 / p95 / p99 | MoQ messages more than 500 ms after their frame |
|---|---|---|---|---|
| 50 ms, 4 Mbps limit | 10 | 64 / 120 / 162 | 61 / 77 / 82 | 0% |
| 50 ms, 2.5 Mbps limit | 10 | 5791 / 10376 / 11127 | 62 / 159 / 183 | 97% |

**Maximum age.** By default a subscription drops a group once a newer one has overtaken it, which suits video and not chat. The `log` track read on the default (`logdefault`) lost messages for good:

| netem | Messages lost on MoQ | Lost on WebSocket |
|---|---|---|
| 50 ms, 1% loss | 18 of 1825 (1.0%) | 0 |
| 50 ms, 3% loss | 36 of 1819 (2.0%) | 0 |
| 50 ms, 5% loss | 92 of 1814 (5.1%) | 0 |

The other `log` runs allowed 30 s. The publisher must also set a maximum age on the track: its default is zero too. `window` restates its records in each new group, and lost nothing on the default.

## Late joiners

10 cold starts per cell. Time from page start until the last 50 messages were there, median (range). The WebSocket path connects, subscribes and calls `chat:history`; the MoQ path opens a session, waits for the broadcast and subscribes to the track.

| netem | WebSocket: connected | WebSocket: history | MoQ: session | MoQ: chat broadcast found | MoQ `window`: history | MoQ `state`: history |
|---|---|---|---|---|---|---|
| none | 3 | 6 (5–11) | 7 | 14 | 19 (18–22) | 18 (17–21) |
| 50 ms | 304 | 407 (406–410) | 307 | 411 | 639 (638–639) | 641 (640–644) |
| 150 ms | 904 | 1227 (1216–1238) | 911 | 1216 | 1915 (1914–1917) | 1928 (1926–1930) |
| 50 ms, 3% loss | 305 | 410 (407–749) | 308 | 511 (window), 417 (state) | 847 (639–989) | 776 (641–1180) |

- Both sessions take the same time to open. The history then takes one round trip on the WebSocket and about three over MoQ: finding the broadcast, then the track information and the subscription.
- A MoQ player has the session open already. Putting the chat track in the video broadcast, or naming it in the catalog, might save the first of those round trips; not tried.
- `window` and `state` give a joiner the last 50 messages from the newest group. `log` cannot: how far back a subscription reaches is an age, not a count.
- The bridge keeps history in memory only. After a restart a joiner would see nothing until it was reloaded from JetStream, which was not built.

## Moderation deletes

A published group cannot be edited, so a delete is new data: a record naming the message (`log`, `window`) or a new snapshot without it (`state`, `statenow`). [deletes.mjs](deletes.mjs) sends five messages, deletes the third, then checks three viewers: one there all along, one joining afterwards, and one asking each track for every group it will still hand out. It then repeats with other viewers holding every track open and asking for all retained groups since before the delete. 3 runs, the same result in each. WebSocket deletes were not tested: the chat service cannot delete yet.

| Track | Viewer there all along | Late joiner shows it | New subscriber asking for old groups gets the text | Same, while others hold old groups |
|---|---|---|---|---|
| `log` | removed | no | **yes** | **yes** |
| `window` | removed | no | **yes** | **yes** |
| `state` (600 s) | removed | no | no | **yes** |
| `statenow` (0 s) | removed | no | no | no |

- With one group per record, order is not guaranteed. In an early run the late joiner on `log` **showed the deleted message**: its delete arrived first. The viewer now remembers deleted ids. Every client would have to.
- "Removed" and "no" are what a well-behaved client displays. On `log` and `window` the late joiner still downloads the text.
- `statenow` stopped a new subscriber from being served the old group. That is not erasure: whoever received the message keeps it, and this test did not ask for old groups by number or look into relay memory.
- On the WebSocket path, history comes from our own JetStream, where the chat service can remove a message. On MoQ the copies are in the relays, including a vendor's if one carries chat.

## If S5 is reopened

- Publish live messages as one group per record, with a maximum age of a few seconds on the track (it also bounds how long a deleted message can be fetched) and on the viewer. The slowest MoQ message in the `log` runs at priority 70 took 449 ms. Short maximum ages were not measured.
- Serve history from a snapshot track with a maximum age of zero, and start a new group on each delete.
- Subscribe chat above video, below audio.
- Keep a set of deleted ids in the client.
- Give publish rights on chat broadcasts only to the chat publisher. The spike's relay accepts anyone.
- Keep the WebSocket for sending, and as the read path when MoQ is unavailable.
- Count what it saves at scale first: connections, gateway memory and relay egress.

## Limits

- One viewer, one channel, 10 messages a second. Nothing about fan-out cost, busy channels, batching or sampling.
- Emulated links only: independent random loss, no bursts, no real Wi-Fi or mobile network, no UDP blocking.
- Chromium only. Muted video; with audio the player buffers more, which widens the gap between chat and picture.
- The video publisher feeds the relay directly. A real ingest and transcode path adds video delay.
- The MoQ path has one more process (the bridge) than a chat service that published MoQ itself would. On loopback the whole difference was 1 ms.
- The host was shared; load average at the start of a run ranged from 4 to 25.

Per-run values are in [results.json](results.json).

## Reproduce

Needs ffmpeg, iproute2, unprivileged user namespaces, Go, Rust through `rustup`, and Node 26. The ports (4820–4824) are used inside the namespaces only.

```sh
cd web && npm ci && npx playwright install chromium && cd ..
scripts/install-moq.sh && scripts/install-chat.sh
cd spikes/s5-chat-moq
(cd bridge && cargo build --release --locked)

# 7 cells of the log track, 3 × 60 s each, plus deletes and late joins; about 30 min
JOIN="base d50 d150 d50-l3" ./run.sh /tmp/s5/log
JOIN="" DELETES=0 CELLS="d50:window d50-l1:window d50-l3:window d50-l5:window \
  d50:log:novideo d50-l1:log:novideo d50-l3:log:novideo d50-l5:log:novideo" ./run.sh /tmp/s5/window
JOIN="" DELETES=0 CELLS="d50-bw4:log d50-bw4:loglow d50-bw4:window \
  d50-bw2.5:log d50-bw2.5:loglow d50-bw2.5:window" ./run.sh /tmp/s5/bandwidth
JOIN="" DELETES=0 TCP_CC=cubic CELLS="d150 d50-l1 d50-l3 d50-l5" ./run.sh /tmp/s5/cubic
JOIN="" DELETES=0 CELLS="d50-l1:logdefault d50-l3:logdefault d50-l5:logdefault" ./run.sh /tmp/s5/default
for i in 1 2 3; do JOIN="" CELLS="" REPS=0 ./run.sh /tmp/s5/deletes$i; done
node summarize.mjs results.json /tmp/s5/*     # prints the tables
```

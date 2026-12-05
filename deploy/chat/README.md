# Chat

Each stream has a chat channel. Clients hold one WebSocket to a Centrifugo
gateway, and the [Go chat service](../../control/chat) handles what they send.

```
client ⇄ Centrifugo gateway ── connect, send, history (HTTP proxy) ──► chat service
              ▲                                                            │
              └────────────── NATS subject chat.<stream> ◄─── publish ─────┘
                                   └─► JetStream stream CHAT (history)
```

The chat service stamps each message with the time it received it and publishes
it once. Core NATS delivers that publish to every gateway with a subscriber, and
JetStream keeps it. The gateways use Centrifugo's NATS broker in raw mode, which
keeps no history of its own, so history comes from JetStream.

## Run

```sh
make chat   # nats-server, the chat service and one gateway
make dev    # in a second terminal: the web app
```

Open <http://127.0.0.1:5180/?name=ann>, the watch page with chat beside the video,
and <http://127.0.0.1:5180/chat.html?name=bob>, chat alone. `?broadcast=live.hang`
picks another stream's channel; the default is `test.hang`. Everything listens on
127.0.0.1.

| Variable | Default |
|---|---|
| `CHAT_NATS_PORT` | `4486` |
| `CHAT_GATEWAY_PORT` (WebSocket clients) | `4487` |
| `CHAT_SERVICE_PORT` (gateways only) | `4488` |
| `WEB_PORT` (web app allowed to connect) | `5180` |
| `CHAT_DATA_DIR` (JetStream storage) | `.tools/chat/<nats port>` |
| `NATS_SERVER_BIN`, `CENTRIFUGO_BIN` | `.tools/bin/nats-server`, `.tools/bin/centrifugo` |

If you change `CHAT_GATEWAY_PORT`, start the web app with
`VITE_CHAT_URL=ws://127.0.0.1:<port>/connection/websocket`.

## Client protocol

Use any [Centrifugo client SDK](https://centrifugal.dev/docs/transports/client_sdk)
against `ws://<gateway>/connection/websocket`.

1. Connect with data `{"name": "ann"}`. The name is a placeholder identity of 1
   to 32 characters; nothing verifies it until accounts exist.
2. Subscribe to `chat:<stream>`, for example `chat:test.hang`. A stream name is
   up to 100 characters: words of letters, digits, `_` and `-`, joined by dots.
3. Once subscribed, call `chat:history` with `{"channel": "chat:test.hang"}`. The
   reply is `{"messages": [...]}`, oldest first: the channel's last 50 messages
   from the past 24 hours. Call it again after a reconnect. A message can arrive
   both live and in history, so drop repeats by `id`.
4. Send with `chat:send` and `{"channel": "chat:test.hang", "text": "hi"}`. Text
   is one line of 1 to 500 characters. The reply is the stored message. Clients
   cannot publish to a channel directly.

A message, live, in history and in the reply to `chat:send`:

```json
{
  "id": "KNLBV4WQGEHL2Q6KJZ2M3SGE5Q",
  "channel": "chat:test.hang",
  "user": "ann",
  "text": "hi",
  "received_at_ms": 1796431475952
}
```

`received_at_ms` is when the chat service received the message, in Unix
milliseconds. The watch page holds each message until the video frame of that
moment is on screen ([web/chat](../../web/chat/README.md#in-step-with-the-video)).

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

`make check` runs the integration test in `control/chat`: pinned nats-server, the
chat service and two gateways with this directory's `centrifugo.json`, and
WebSocket clients on both. It checks that messages cross between them within 500
ms, carry the receive time, and come back as history. It uses free ports, or four
from `CHAT_TEST_PORT` up. `make e2e` repeats the two-browser case on the chat
page, on ports 4499–4501 (`E2E_CHAT_PORT`).

## Before this leaves a development machine

- The chat service believes the user name in each request. Only the gateways may
  be able to reach its port.
- NATS has no authentication here. Anyone who can reach it can publish messages
  the chat service never saw.
- There is no moderation, rate limit or batching yet.

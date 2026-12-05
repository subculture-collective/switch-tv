# switch-tv

A live streaming platform built on Media over QUIC (MoQ). The design and delivery
plan are in [docs/architecture-plan.md](docs/architecture-plan.md). So far a local
relay plays a test pattern, or a WHIP or SRT stream, into a watch page, and a
chat page lets browsers talk in a stream's channel. A transcoder publishes a
rendition ladder for each stream.

| Directory | Contents |
|---|---|
| `services/` | Rust workspace for the media services, the [ingest gateway](services/ingest/README.md) and the [transcoder](services/transcode/README.md) |
| `control/` | Go module for the control plane and the chat service |
| `web/` | TypeScript web app (watch and chat pages) and the [player component](web/player/README.md) |
| `deploy/chat/` | [Chat](deploy/chat/README.md): Centrifugo gateway and NATS config, local runner |
| `scripts/`, `dev/` | Local stack: tool installer, test publisher, relay config |
| `spikes/` | Time-boxed experiments |

## Requirements

Linux (x86_64 or aarch64) with `make`, `curl`, `ffmpeg` (with libx264,
drawtext and libsrt), Rust through `rustup`, Go 1.27, and Node 26 with npm
(`web/.node-version`).

## Run

```sh
make dev
```

This installs the web dependencies and the pinned MoQ binaries, then starts
moq-relay, a 720p30 test-pattern publisher (broadcast `test.hang`) and the web
app, all on 127.0.0.1. Open <http://127.0.0.1:5180/> in Chromium. Ctrl-C stops
all three.

| Variable | Default |
|---|---|
| `RELAY_PORT` | `4480` (UDP and TCP) |
| `WEB_PORT` | `5180` |
| `BROADCAST` | `test.hang` |
| `RELAY_BIN`, `MOQ_BIN` | `.tools/bin/moq-relay`, `.tools/bin/moq` |

For example, `RELAY_PORT=4600 WEB_PORT=5600 make dev`.

To go live from OBS or ffmpeg, run `make ingest` in a second terminal and open
<http://127.0.0.1:5180/?broadcast=live.hang>. URLs and encoder settings are in
[services/ingest](services/ingest/README.md).

For 720p, 480p and 360p rungs of that stream, run `make transcode` in a third
terminal and open <http://127.0.0.1:5180/?broadcast=live.hang/transcode.hang>.
See [services/transcode](services/transcode/README.md).

To chat, run `make chat` in another terminal and open
<http://127.0.0.1:5180/chat.html>. Ports and the client protocol are in
[deploy/chat](deploy/chat/README.md).

## Check

```sh
make check   # format check, lint and tests: Rust, Go, TypeScript
make e2e     # starts the stack, ingest and chat; checks them in headless Chromium
make e2e-transcode   # checks the rendition ladder; needs a hardware H.264 encoder
make fmt     # apply formatters
```

`make e2e` uses ports 4490, 5190, 4491–4496 and 4497–4499 (`E2E_RELAY_PORT`,
`E2E_WEB_PORT`, `E2E_INGEST_PORT`, `E2E_CHAT_PORT`) and downloads Playwright's
Chromium on first use. On a fresh machine its system libraries may need
`cd web && npx playwright install-deps chromium`.
GitHub Actions runs `make check` and `make e2e`.

## Pinned MoQ versions

| Component | Version | Pinned in |
|---|---|---|
| moq-relay (release binary) | 0.17.19 | `scripts/install-moq.sh` |
| moq-cli, the `moq` command (release binary) | 0.14.20 | `scripts/install-moq.sh` |
| `moq` for the transcoder only (source build) | moq-dev `650aae7` | `services/transcode/build-moq.sh` ([why](services/transcode/README.md#which-moq)) |
| `@moq/watch` (player) | 0.6.6 | `web/package.json` |
| `@moq/hang`, `@moq/net` (via `@moq/watch`) | 0.5.4, 0.4.8 | `web/package-lock.json` |

Publisher, relay and player negotiate `moq-lite-06`. Upgrade these together and
rerun `make e2e`.

Chat versions are listed in [deploy/chat](deploy/chat/README.md#pinned-versions).

The published npm packages install and run as they are. The Nix-built
`@moq/libav` workaround from spike S1 is only needed in the upstream checkout.

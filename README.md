# Zaal

Zaal (formerly switch-tv) is SUBCULT's live streaming platform, at <https://zaal.subcult.tv>. Internal names (services, units, paths, the database) still say switch-tv.

It is built on Media over QUIC (MoQ). The design and delivery
plan are in [docs/architecture-plan.md](docs/architecture-plan.md). So far a local
relay plays a test pattern, or a WHIP, SRT or RTMP stream, into a watch page, with the
stream's chat beside it held to the frame on screen. Signed-in users chat, with
moderation. A transcoder publishes a rendition ladder for each stream, and a
packager serves it as LL-HLS too. Users can sign up, sign in with a password or a
passkey, and hold a role. Streamers go live with a stream key, and a directory
page lists the live channels with their viewer counts. A streamer can invite guests
into a LiveKit room to talk with them on camera, and the room's mix replaces the
stream's picture while guests are on.

| Directory | Contents |
|---|---|
| `services/` | Rust workspace for the media services, the [ingest gateway](services/ingest/README.md), the [transcoder](services/transcode/README.md), the [LL-HLS packager](services/packager/README.md) and the [recorder](services/recorder/README.md); the [Stage mixer](services/mixer/README.md) is Node |
| `control/` | Go module for the control plane ([accounts, stream keys and the directory](control/README.md)), the ingest gateway's key check and the chat service |
| `web/` | TypeScript web app (watch, directory, account and chat pages), the [player component](web/player/README.md) and the [chat panel](web/chat/README.md) |
| `deploy/chat/` | [Chat](deploy/chat/README.md): Centrifugo gateway and NATS config, local runner |
| `deploy/control/` | Local runner for Postgres and `controld` |
| `deploy/stage/` | [Stage rooms](deploy/stage/README.md): LiveKit config, unit and install script for Kvant, local runner |
| `tools/load/` | [Load test](tools/load/README.md): synthetic viewers on both tiers, with a report |
| `deploy/probe/` | The [probe](deploy/monitoring/README.md#probes-and-alerts) that plays a test stream all day, for the alerts |
| `scripts/`, `dev/` | Local stack: tool installer, test publisher, relay config |
| `spikes/` | Time-boxed experiments |

## Requirements

Linux (x86_64 or aarch64) with `make`, `curl`, `git`, `ffmpeg` (with libx264,
drawtext and libsrt), Rust through `rustup`, Go 1.27, and Node 26 with npm
(`web/.node-version`). The first `make dev`, `make ingest` or `make e2e` builds
the pinned `moq` and `moq-relay` from source, which takes several minutes.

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

The pinned `moq` and `moq-relay` refuse to start when any other variable whose
name begins with `MOQ_` is set, so the scripts unset `MOQ_BIN` before running
them.

For example, `RELAY_PORT=4600 WEB_PORT=5600 make dev`.

To go live from OBS or ffmpeg, run `make control` and then
`make ingest STREAMS=<name>.hang:4481:4482:4479` in other terminals, make a stream key
on the account page, and open <http://127.0.0.1:5180/?broadcast=<name>.hang>.
`INGEST_AUTH=off make ingest` skips keys for a quick local try with `live.hang`.
URLs, keys and encoder settings are in [services/ingest](services/ingest/README.md).

For 720p, 480p and 360p rungs of `live.hang`, run `make transcode` in another
terminal and open <http://127.0.0.1:5180/?broadcast=live.hang/transcode.hang>.
See [services/transcode](services/transcode/README.md).

To serve that stream and its rungs as LL-HLS, run `make packager` in another
terminal and play <http://127.0.0.1:4470/live.hang/index.m3u8>. See
[services/packager](services/packager/README.md).

To record every rendition to an S3-compatible bucket, set the store's variables
and run `make record`. See [services/recorder](services/recorder/README.md).

To chat, run `make chat` and `make control` in two more terminals and sign up at
<http://localhost:5180/account.html>. The watch page
(<http://localhost:5180/?broadcast=test.hang>) shows the stream's chat beside the
video, [in step with it](web/chat/README.md); <http://localhost:5180/chat.html> is
chat alone. Ports, the client protocol and moderation are in
[deploy/chat](deploy/chat/README.md).

For accounts, run `make control` in another terminal and open
<http://localhost:5180/account.html>. Emails are written to
`.tools/control/mail-4484/` instead of sent. Live channels and their viewer
counts are on <http://localhost:5180/directory.html>. See
[control](control/README.md). Without `make control` the watch page still plays,
but its viewer heartbeats fail and the web server logs a proxy error for each.

To try a Stage room, run `make stage` and `make control` in two more terminals, make
an account a streamer (above) and open <http://localhost:5180/stage.html>. Invite
links open the same page. See [deploy/stage](deploy/stage/README.md). To mix the room
into the stream, give the stream a mix port in `make ingest` and run `make mix`
([services/mixer](services/mixer/README.md)).

## Check

```sh
make check   # format check, lint and tests: Rust, Go, TypeScript, the load test and probe
make e2e     # starts the stack, ingest and chat; checks them in headless Chromium
make e2e-transcode   # checks the rendition ladder; needs a hardware H.264 encoder
make load            # 10 streams and 1,000 synthetic viewers on MoQ and LL-HLS, with a report
make load-chat       # 50 chat messages a second to 1,000 connections, for a minute
make probe-alert     # stops a test stream and waits for the probe's alert; needs Docker
make fmt     # apply formatters
```

`make e2e` uses ports 4490, 5190, 4491–4498, 4499–4501, 4502–4509, 4510–4516,
4517, 4518–4519 and 4520–4522 (`E2E_RELAY_PORT`, `E2E_WEB_PORT`, `E2E_INGEST_PORT`,
`E2E_CHAT_PORT`, `E2E_CONTROL_PORT`, `E2E_HLS_PORT`, `E2E_RTMP_PORT`,
`E2E_STAGE_PORT`, `E2E_MIX_PORT`; the 4502 range includes the relay's auth server). Its relay refuses anonymous sessions, as the managed one does, with a
test signing key in `.tools/e2e/`. It downloads Playwright's Chromium and
MediaMTX on first use. Its LL-HLS test needs `ffprobe`, and the transcoder it
starts falls back to a software encoder without a GPU. `make check` and
`make e2e` download Postgres 18 for the account tests on first use. On a fresh
machine Chromium's system libraries may need
`cd web && npx playwright install-deps chromium`.
GitHub Actions runs `make check` and `make e2e`.

## Pinned MoQ versions

| Component | Version | Pinned in |
|---|---|---|
| moq-relay, built from source | moq-dev `650aae7` (unreleased, 2026-12-04) plus two patches | `scripts/install-moq.sh` |
| moq-cli, the `moq` command, built from source with `transcode` | moq-dev `650aae7` plus two patches | `scripts/install-moq.sh` |
| `moq-net`, `moq-tokio`, `hang`, in the load test's viewer | moq-dev `650aae7` | `tools/load/viewer/Cargo.toml` |
| `@moq/watch` (player) | 0.6.6, the latest release | `web/package.json` |
| `@moq/hang`, `@moq/net` (via `@moq/watch`) | 0.5.4, 0.4.8 | `web/package-lock.json` |

The CLI and relay come from a commit on moq-dev main because no release puts
ingested frames on the catalog clock yet (moq-dev/moq#9633; see
[services/ingest](services/ingest/README.md#capture-wall-clock-time)). The
player stays on the 0.6.6 release: it plays the newer relay over `moq-lite-06`,
and `web/player/clock.ts` reads the clock where the newer publisher writes it.
To return to releases once one carries the fix, restore the release download in
`scripts/install-moq.sh` from commit 56e54ae with the new versions and sums.
Upgrade these together and rerun `make e2e`.

Chat versions are listed in [deploy/chat](deploy/chat/README.md#pinned-versions).

MediaMTX 1.22.1, which cuts LL-HLS, is a release binary pinned by SHA-256 in
`scripts/install-mediamtx.sh`; hls.js 1.7.4, in `web/package.json`, plays it in
tests.

The published npm packages install and run as they are. The Nix-built
`@moq/libav` workaround from spike S1 is only needed in the upstream checkout.

# switch-tv architecture and delivery plan

Status: draft, 2026-12-04. Facts about MoQ, browsers and vendors were checked on that date; recheck them at each phase gate, because the MoQ drafts change every few months.

## 1. Goal

A live streaming platform that hosts many concurrent streams, with chat, and serves from a few hundred to 300,000 concurrent viewers. It uses three delivery tiers. MoQ (Media over QUIC) is the default tier for capable viewers from the start, not a later add-on, and LL-HLS backs it up.

### Targets

| Measure | Target |
|---|---|
| Concurrent viewers, platform total | 300,000 |
| Concurrent viewers, single stream | 300,000 (worst case: one huge event) |
| Concurrent live streams | Hundreds; size the transcode pool per phase |
| Latency, Stage tier (WebRTC) | under 300 ms |
| Latency, Live tier (MoQ) | 0.3–1 s |
| Latency, Fallback tier (LL-HLS) | 2–4 s |
| Startup time | under 1.5 s on MoQ, under 3 s on LL-HLS |
| Chat delivery | under 500 ms after the matching video frame is shown |

### Out of scope for now

- DRM. WebCodecs cannot play encrypted media, so DRM content would have to use the LL-HLS tier only. Add it later if licensed content requires it.
- Native mobile and TV apps. Browsers come first; the player design keeps native apps possible.
- Monetisation, payouts and ads.

## 2. The three tiers

| Tier | Who uses it | Protocol | Latency | Scale |
|---|---|---|---|---|
| **Stage** | Streamer, co-hosts, invited guests, small interactive rooms | WebRTC through an SFU | under 300 ms | Tens to low hundreds per room |
| **Live** (default) | Every viewer whose browser and network support it | MoQ over WebTransport (QUIC), with a WebSocket transport where the relay supports it | 0.3–1 s | Full scale, through relays |
| **Fallback** | iOS/macOS below 26.4, networks that block UDP, DRM content, viewers whose MoQ session fails | LL-HLS (CMAF) through a CDN | 2–4 s | Full scale, through CDN |

The player picks the tier itself. Viewers never choose a protocol. The only visible difference is a latency indicator.

## 3. System overview

```
             ┌─────────────── Stage tier (WebRTC SFU) ───────────────┐
 Guests ────►│  SFU room  ──►  Compositor (mixes guests into one feed) │
             └──────────────────────────┬─────────────────────────────┘
                                        │ program feed
 Streamer ──► Ingest gateway ───────────┤
  (WHIP / SRT / RTMP / MoQ)             ▼
                              Transcoder (ABR ladder, GPU)
                                        │  one encode
                                        ▼
                              Packager: CMAF chunks + MoQ catalog
                                   │                    │
                    MoQ publisher  │                    │  LL-HLS origin
                                   ▼                    ▼
                   MoQ relay mesh (Cloudflare +   Origin shield ──► CDN(s)
                   own relays on bare metal)            │
                                   │                    │
                                   └──── Player ────────┘
                                (picks MoQ or LL-HLS, switches on failure)

 Chat:  Client ⇄ WebSocket gateways ⇄ NATS (sharded pub/sub) ⇄ chat service ⇄ moderation
 Control plane: accounts, stream keys, relay/CDN tokens, directory, viewer counts, VOD
```

### Design rules

1. **Encode once, deliver many ways.** The transcoder produces one CMAF ladder. LL-HLS and MoQ both carry those same chunks, so adding or dropping a tier never touches encoding.
2. **Protocols live at the edges.** Ingest adapters convert every input into one internal form. Delivery adapters convert that form into each output. The core knows nothing about RTMP, WHIP, HLS or MoQ.
3. **Every delivery path has a fallback.** MoQ falls back to LL-HLS. Each relay vendor is backed by the other. Each CDN is backed by a second CDN once traffic justifies it.
4. **Pin MoQ versions.** Record which draft (IETF moq-transport version, or moq-lite version) each component speaks, and upgrade them together behind a feature flag.

## 4. Components

### 4.1 Ingest gateway

- **WHIP** (WebRTC ingest): OBS 30 and later supports it natively. Sub-second first hop. This is the preferred ingest.
- **SRT**: for hardware encoders and poor networks. Handles packet loss better than RTMP.
- **RTMP**: compatibility for older tools. Expect about a second more latency on a real network, since it runs over TCP; on loopback it added none over SRT ([measured](../services/ingest/README.md#rtmp-latency-compared-with-srt)).
- **MoQ ingest** (experimental): the moq-dev OBS plugin publishes directly over MoQ. Its prebuilt binaries cover macOS and Windows only, and are unsigned. Offer it as an opt-in beta.
- Every input is authenticated by a stream key. The gateway normalises timestamps and adds a wall-clock capture time to each frame. Chat sync depends on it (section 4.8).

Decided in S3 (2026-12-04): the moq-dev `moq` CLI is the ingest gateway (`import srt` and `import webrtc` for WHIP both tested). Streamers must send 1 s keyframes; a browser WHIP publisher sent one about every 4 s. See [spikes/s3-pipeline](../spikes/s3-pipeline/README.md).

Built in [services/ingest](../services/ingest/README.md), one `moq` process per stream and protocol. Stream keys are checked by `ingestd`, a small Go gateway on the public ports, because the `moq` CLI has no hook for them: it asks the control plane about the SRT stream id or the WHIP bearer token before the connection reaches the listener. The capture wall-clock time is not delivered yet: moq-cli 0.14.20 advertises the catalog `clock` but does not place ingested frames on it.

### 4.2 Transcoder

- GPU encode (NVENC; Intel QSV as a cheaper option). FFmpeg or GStreamer pipelines, one worker per stream, scheduled across a pool.
- Homelab MVP (decided in S3): `moq transcode` with VA-API on Kvant's AMD iGPU (about 8 real-time 1080p ladders), x264 as overflow (about 13 more). Almaz's GTX 1080 manages only about 2 concurrent ladders because of the GeForce encoder-session limit, so it is not used.
- Built in [services/transcode](../services/transcode/README.md). It added 0–33 ms on loopback. `moq transcode` has no x264: its software encoder is OpenH264, which skips frames, and capacity with `moq transcode` is still unmeasured.
- Starting ladder: 1080p60 6 Mbps, 720p60 3.5 Mbps, 480p 1.5 Mbps, 360p 0.8 Mbps, audio-only. H.264 for every rung. Add AV1 rungs when GPU capacity allows; AV1 cuts bandwidth by about 30% for viewers who can decode it.
- Low-latency settings: no B-frames, 1 s GOP, closed GOPs aligned across all rungs. MoQ groups and LL-HLS segments both start on these keyframes.
- Partner streams may pass through untranscoded ("source only") to save GPU time; their viewers get no quality switching.

### 4.3 Packager

Homelab MVP (decided in S3): MediaMTX produces LL-HLS from `moq export` copied over SRT, with no second encode. It is a stopgap until moq-dev adds LL-HLS parts to its HLS export ([moq-dev/moq#10195](https://github.com/moq-dev/moq/issues/10195), still open on 2026-12-05). MediaMTX serves one rendition per path, so we write the multivariant playlist.

Built in [services/packager](../services/packager/README.md): 1.3–2.4 s glass-to-glass in hls.js on one host, with `EXT-X-PROGRAM-DATE-TIME` and every rendition's timestamps moved onto MoQ's capture clock. The export is fragmented MP4, because `moq export ts` cannot select a rendition. Safari is untested.

- Cuts each rung into CMAF chunks. LL-HLS parts are about 333 ms; MoQ objects are one frame (LOC) or one chunk (CMAF), depending on the format chosen in spike S2.
- Writes two outputs from the same chunks:
  - an LL-HLS playlist with `EXT-X-PROGRAM-DATE-TIME`, served from the origin;
  - a MoQ catalog listing the tracks (video rungs, audio, captions), published to the relays.
- MoQ media format: choose in spike S2 between
  - **hang / moq-lite** (moq-dev project): most complete open-source stack today, with relay, player, OBS plugin and CLI. Its protocol is an individual IETF draft (`draft-lcurley-moq-lite`), not the working group draft.
  - **IETF MSF with LOC or CMSF packaging** (`draft-ietf-moq-msf`, `draft-ietf-moq-cmsf`): the working-group direction, which Cloudflare and other vendors will converge on. Fewer finished open-source parts.
  - Recommendation: start on hang/moq-lite to ship the spikes fast, keep the packager's MoQ output behind an interface, and plan a switch to MSF/CMSF once the working group drafts settle and Cloudflare supports them.
  - **Decided in S2 (2026-12-04):** moq-lite (`moq-lite-06`) with the hang catalog for our own paths; the relay keeps moq-transport drafts 18/20/22 enabled for third parties. The moq-dev stack already reads and writes MSF (`.msf` broadcasts) and LOC, so moving later is mostly a player catalog change. Cloudflare's relays carry the hang catalog over moq-transport-18, so using them does not force that move (S6). MediaMTX v1.22.1 and moq-relay could not exchange a broadcast in either direction on draft 22. See [spikes/s2-format](../spikes/s2-format/README.md).

### 4.4 MoQ relay mesh

- **Managed:** Cloudflare's MoQ relay network (330+ cities), the one outside relay vendor. It speaks IETF moq-transport (drafts 14, 16 and 18), not moq-lite; we reach it over draft-18. Relays are self-serve, free during the beta, with $0.05/GB announced for general availability. It is not ready for viewers: in S6 the player often got no picture when joining a stream late, and the publisher's session closed 30 s after the last viewer left. See [spikes/s6-cloudflare](../spikes/s6-cloudflare/README.md).
- **Self-hosted:** `moq-relay` (moq-rs) clusters on bare-metal servers with unmetered or flat-rate bandwidth, in three to five regions to start. Relays form a tree: origin relay per region, edge relays below it.
- Run both. The control plane hands each viewer a relay URL and a token, picked by region, vendor health and cost. If one side fails, new sessions go to the other.
- Authentication on our relays: short-lived JWT per viewer, scoped to one broadcast. The relay checks it on subscribe.
- Authentication on Cloudflare: it signs its own tokens, each covering a whole relay for publish and subscribe or subscribe only, at most 10 per relay. Per-viewer or per-broadcast tokens are not possible, so only public streams can go through it, with a shared subscribe-only token that the broker rotates.

### 4.5 LL-HLS delivery

- Origin: the packager writes to an origin service (a small Go/Rust server, or OvenMediaEngine's LL-HLS output) behind an origin shield. For now the packager is its own origin, over plain HTTP with no access control.
- CDN: start with one CDN that supports LL-HLS blocking playlist reloads and preload hints (Cloudflare, Fastly, Akamai, Bunny, CDN77). Add a second CDN at phase 3 and steer between them by cost and error rate.
- Tokenised URLs so streams cannot be hot-linked.

### 4.6 Stage tier (WebRTC)

- LiveKit, self-hosted, for rooms: the streamer and guests talk in under 300 ms.
- A compositor mixes the room into one program feed and sends it to the transcoder like any other ingest.
- **Decided in S7 (2026-12-05):** one `livekit-server` 1.13 process, single node, no Redis. Guests saw each other in 36–50 ms on loopback and 102–249 ms with each guest 25–100 ms from the server. The compositor is a headless Chromium page of our own that joins the room, draws the guests and sends WHIP to the existing ingest: 100 ms from guest to MoQ viewer, 0.7 of a core per room. LiveKit Egress took 1.5 s and GStreamer 465 ms, and GStreamer's LiveKit source is not packaged. The ingest must ask the compositor for a keyframe every second, or late viewers fetch the whole stream; a patch to the WHIP importer does that. See [spikes/s7-stage](../spikes/s7-stage/README.md).
- Built so far (#62): `controld` gives each streamer a room, expiring invite links and join tokens by role, and `web/stage.html` lets an invited guest join with camera and microphone. On loopback, guests saw each other in 33 ms median, 67 ms p95. [deploy/stage](../deploy/stage/README.md) has the service for Kvant, not yet installed.
- Built in #66: [services/mixer](../services/mixer/README.md) keeps the compositor page in headless Chromium for each stream. While a guest is on camera, the page sends the mix over WHIP to a mix port on the ingest, which publishes it under the stream's own broadcast name. The relay serves the newest publisher of a name and falls back to the one before, so the mix replaces the streamer's feed and the feed returns when the mix ends. The broadcast continues for viewers: in the e2e test the player switched in 34–83 ms, with no error and no fallback to LL-HLS. The mix adds about 50–100 ms between a guest's camera and the time ingest stamps the frame, and that stamp is the clock chat sync reads. The keyframe patch is in `scripts/install-moq.sh`.
- Optional "front row": up to a few hundred viewers subscribe to the room directly for the lowest latency. Useful for auctions, Q&A and games. Charge or limit it; it is the most expensive tier per viewer.
- Built so far (#89): controld caps front-row seats per stream (5 by default) and the player offers a seat while the room is live, joins as a hidden subscriber and reports tier `stage` in its QoE events. A viewer over the cap stays on MoQ.

### 4.7 Player (web)

- One player component with two engines:
  - **MoQ engine:** WebTransport + WebCodecs decode + canvas or `VideoFrame` rendering, built on hang's player or our own.
  - **LL-HLS engine:** hls.js in low-latency mode; native playback in Safari.
- Tier selection on start:
  1. If `WebTransport` and `VideoDecoder` exist and the stream is not DRM, try MoQ with a 1.5 s timeout.
  2. Otherwise, or on timeout, start LL-HLS.
  3. During playback, after repeated stalls on MoQ, switch to LL-HLS at the next keyframe and try MoQ again later.
- Quality switching: the MoQ engine subscribes to one rung at a time and switches rungs at group (keyframe) boundaries based on measured throughput.
- Latency control: keep a target buffer (for example 300 ms on MoQ, 2.5 s on LL-HLS), and speed playback up or down by up to 5% to hold it.
- Report QoE (section 4.10) from both engines in the same format.

Built so far, in [web/player](../web/player/README.md): the component, the MoQ
engine, the LL-HLS engine (hls.js) and the tier selection above. `@moq/watch`
picks the rung; the player adds a way to finish a switch down over a link too slow
for the current rung. "Repeated stalls" is three within 30 s, or one of 2 s, and
MoQ is tried again after 10 s, doubling to every 5 minutes.
Latency control holds 300 ms on MoQ (by moving `@moq/watch`'s delay, which has no
playback rate) and 2.5 s on LL-HLS (through the video's playback rate), up to 5%
either way. Players send QoE events in batches to `POST /api/qoe` in `controld`,
which checks and counts them; storing them is issue #28.

### 4.8 Chat and live events

- **Transport:** WebSocket gateways in each region. Centrifugo is the first choice (off the shelf, handles history and presence). NATS JetStream underneath, sharded by channel.
- **Fan-out at scale:** gateways batch outgoing messages every 100–250 ms. Above a set rate per channel (for example 30 messages a second), clients receive a sample plus a count. Slow mode and per-user rate limits are channel settings.
- **Moderation:** every message passes a moderation step before fan-out: blocklists, ban and timeout checks, link rules, and an optional model-based classifier that holds messages for review. Moderator actions (delete, ban) are themselves messages on the channel.
- **Storage:** messages go to a log (NATS stream) and then to Postgres for the hot window; ScyllaDB or object storage if volume demands it.
- **Sync with video:** every message carries the server receive time. The player knows the capture time of the frame on screen (from section 4.1), and holds each message until that frame time passes. Viewers 3 s behind on LL-HLS and 0.5 s behind on MoQ both see chat line up with the video.
- **IRC compatibility (later):** chat does not run on an IRC server, because IRC servers send every message to every member of a channel one by one, with no batching, sampling or moderation step before fan-out, and server linking does not hold up with 300k members in one channel. A thin IRC gateway (IRCv3 tags, `server-time`, SASL login with platform tokens) can translate to the chat service later, so bots and third-party chat clients can connect. Twitch uses this pattern: an IRC-style interface over its own backend.
- **Built so far** ([deploy/chat](../deploy/chat/README.md)): Centrifugo gateways on NATS, a Go chat service that stamps the receive time and publishes, and 50 messages of history per channel from JetStream (Centrifugo's NATS broker keeps none). Signed-in users connect with a token from the control plane; guests read. The service applies a blocklist, bans, time-outs, a per-user rate limit and slow mode before publishing, and moderators delete messages. It delivers each channel in batches every 150 ms and samples over 30 messages a second, per service instance. The watch page shows chat beside the video and holds each message for the frame on screen, at most 15 s ([web/chat](../web/chat/README.md)). A moderator console shows each user's recent messages and the actions against them, and admins read an audit log of every action. A per-channel link rule and an optional classifier hold messages for moderators to approve or reject; a failing classifier lets messages through. No classifier model is chosen yet. Sharding is still to do.
- **Chat as a MoQ track: not adopted (spike S5, 2026-12-04).** On emulated links a MoQ chat track was no faster than the WebSocket without loss, and had a shorter delay tail with 1–5% loss, but the video frame it syncs to was later still on both paths. A delete cannot make relays forget a message they hold. Revisit if gateway connections become a significant cost at scale, or if a feature needs messages ahead of the video. Reactions were not measured. See [spikes/s5-chat-moq](../spikes/s5-chat-moq/README.md).

### 4.9 Control plane

- Accounts, roles (viewer, streamer, moderator, admin), stream keys.
- **Built so far** ([control](../control/README.md)): accounts in Postgres with email and password (argon2id) or passkeys, email verification and password reset through Brevo, server-side sessions in a `__Host-` cookie, and the four roles gating the moderator and admin endpoints. Stream keys: one per streamer, stored as a SHA-256, replaced in one statement so the old key stops at once, checked by ingest through an internal API. It also issues the tokens that identify users to chat.
- Stream directory and live status. Built: live channels are the broadcasts the relay announces that belong to a streamer's account, read once a second.
- Session broker: issues MoQ relay tokens, CDN URLs and Stage room tokens; picks vendor and region.
- Viewer counts: players send a heartbeat every 30 s; counts are aggregated per stream in Redis or ClickHouse. Built for the homelab MVP: counts are kept in memory in `controld`, one instance only.
- VOD and clips: the packager also writes CMAF chunks to object storage; a recording is a playlist over them. Clips are byte ranges of the same files.
  - **Storage (spike S8, 2026-12-05, awaiting the owner's decision):** Cloudflare R2 is proposed, with every rendition kept for 30 days. A 3-hour 1080p stream takes 16.8 GB. `moq export archive` records neither the transcoder's rungs nor CMAF, so recording needs its own service. See [spikes/s8-recording-storage](../spikes/s8-recording-storage/README.md).

### 4.10 Observability

- QoE events from players: startup time, rebuffer ratio, current latency, tier, rung, errors. Send them to ClickHouse; use CMCD headers on the LL-HLS path. Built for the homelab MVP: they are kept in Postgres and Prometheus, with Grafana dashboards ([deploy/monitoring](../deploy/monitoring/README.md)); no ClickHouse or CMCD.
- Server metrics: Prometheus for ingest, transcode, relays, origin, chat gateways.
- Dashboards per tier: share of viewers on MoQ versus LL-HLS, and why viewers fell back. That share is the main signal for how far MoQ can be trusted.
- Synthetic viewers in each region that play a test stream all day and alert on latency or failures.

## 5. Latency budget (Live tier)

| Step | Budget |
|---|---|
| Capture and encode at the streamer | 50–150 ms |
| First hop (WHIP or SRT) | 30–100 ms |
| Transcode | 100–250 ms |
| Packaging and publish | 10–50 ms |
| Relay hops (2–3) | 20–100 ms |
| Player jitter buffer and decode | 150–300 ms |
| **Total** | **about 0.4–0.95 s** |

Transcoding is the biggest controllable cost. Source-only streams skip it.

## 6. Cost model

Assumptions: average delivered bitrate 2.5 Mbps, so about 1.125 GB per viewer-hour. These are planning estimates, not quotes.

| Item | Unit cost (estimate) | At 300k viewers for one hour |
|---|---|---|
| Delivery, CDN at large committed volume | $0.005–0.02 / GB | $1,700–6,800 |
| Delivery, CDN at list price | $0.03–0.08 / GB | $10,000–27,000 |
| Delivery, Cloudflare MoQ | free during beta; $0.05 / GB announced for general availability (2025-08) | about $16,900 at the announced price |
| Delivery, own relays on bare metal | flat monthly per 10–25 Gbps port | needs about 750 Gbps at peak plus 30% headroom; get quotes |
| Stage tier, managed WebRTC | about $0.05 / GB and up | apply only to the small front-row audience |
| Transcode | about one GPU per 10–20 streams for a full H.264 ladder | scales with streams, not viewers |
| Chat | a few gateway servers per 100k connections | small next to delivery |

What this means:

- Delivery is 80–95% of the running cost at scale, whatever the protocol. Negotiated bandwidth decides profitability.
- Own MoQ relays on flat-rate bandwidth are the main way to beat CDN prices. They are worth it once average traffic stays high; peaks can spill to Cloudflare or the CDN.
- AV1 rungs cut delivery cost by about 30% for viewers who can decode AV1. That GPU spend pays back quickly at scale.

## 7. Phased plan

Each phase ends with a gate: measured results checked against its exit criteria before the next phase starts.

### Phase 0: spikes (3–4 weeks)

| Spike | Question | Done when |
|---|---|---|
| S1 | Does OBS → moq-relay → browser work end to end at under 1 s? | Measured glass-to-glass latency on 3 browsers, including Safari 26.4+. **Partly done 2026-12-04:** about 0.19 s in Chromium and 0.13–0.16 s in Firefox on loopback; Safari and real networks still to test. See [spikes/s1-moq-latency](../spikes/s1-moq-latency/README.md). **Emulated loss 2026-12-04:** 0.3–0.65 s with 50–150 ms delay and up to 1% loss; playback often breaks down at 3% loss and above. See [spikes/s1-impairment](../spikes/s1-impairment/README.md) |
| S2 | Which MoQ format: hang/moq-lite or MSF with LOC/CMSF? | Written decision with interop results against Cloudflare's relay. **Done 2026-12-04:** moq-lite + hang; interop tested against MediaMTX (failed both ways); Cloudflare left to S6. See [spikes/s2-format](../spikes/s2-format/README.md) |
| S3 | Can one encode feed both LL-HLS and MoQ? | One FFmpeg/GStreamer pipeline drives both players from the same chunks. **Done 2026-12-04:** moq CLI for ingest and transcode, MediaMTX for LL-HLS (about 1.8 s). See [spikes/s3-pipeline](../spikes/s3-pipeline/README.md) |
| S4 | How many test viewers fail MoQ and need LL-HLS? | Fallback rate measured from home, mobile and corporate networks |
| S5 | Does chat as a MoQ track work? | Prototype with timing compared against WebSocket. **Done 2026-12-04:** it works, but chat stays on the WebSocket. See [spikes/s5-chat-moq](../spikes/s5-chat-moq/README.md) |
| S6 | Does Cloudflare's provisioned relay support token auth and our draft version? | Written answer, plus pricing if published. **Done 2026-12-05:** draft-18 interop works for a single viewer; tokens are relay-wide only; free in beta; two failures block real viewers. A provisioned relay is still untested (needs the owner's account). See [spikes/s6-cloudflare](../spikes/s6-cloudflare/README.md) |

### Phase 1: single-region MVP (6–8 weeks)

- WHIP and SRT ingest, GPU transcode, packager with both outputs, one relay region, one CDN.
- Player with both engines and automatic fallback.
- Chat on Centrifugo with moderation basics, synced to video.
- Accounts, stream keys, directory.
- Exit: 10 concurrent streams and 1,000 synthetic viewers with p95 latency under 1 s on MoQ and under 4 s on LL-HLS, and a fallback rate recorded.

### Phase 2: product features (6–8 weeks)

- Stage tier on LiveKit with compositor; front-row option.
- VOD, clips, viewer counts, QoE dashboards.
- Moderator tools, slow mode, rate limits.
- Exit: a real streamer runs a 3-hour show with guests and no manual intervention.

### Phase 3: scale to 10–30k (6–8 weeks)

- Relays in three to five regions; Cloudflare relay as the second vendor.
- Session broker picks relay and CDN by region and health.
- Second CDN; CDN contract negotiation.
- AV1 rungs.
- Load test: 30k synthetic viewers on one stream, and 200 concurrent streams.
- Exit: load test passes; losing one relay vendor or one region moves viewers without a visible outage.

### Phase 4: scale to 300k (8–12 weeks)

- Relay tree sized for about 1 Tbps; capacity contracts in place.
- Chat sharding and sampling tested at 300k connections in one channel.
- Chaos tests: kill relays, a CDN, a chat shard, a transcoder mid-stream.
- Migrate to the IETF MoQ drafts if S2 chose moq-lite and the working group drafts have settled.
- Exit: 300k synthetic viewers on one stream, with chat at 50 messages a second, within targets.

## 8. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| MoQ drafts change incompatibly | Relays and players break on upgrade | Pin versions, upgrade all parts together, keep MoQ behind an interface |
| UDP blocked on some networks | Those viewers cannot use MoQ | LL-HLS fallback; WebSocket transport where the relay supports it |
| Cloudflare MoQ interop failures (S6) | Viewers outside the LAN get no MoQ picture, or lose the stream | Pass `spikes/s6-cloudflare/joins.sh` on a provisioned relay before sending viewers; LL-HLS fallback |
| Cloudflare MoQ tokens cover a whole relay | A copied viewer token opens every stream on that relay | Public streams only; rotate the token; own relays for anything restricted |
| Cloudflare MoQ beta API or price changes | Rework, or a higher bill | Keep the relay URL and token behind the session broker; recheck at each phase gate |
| WebCodecs decode drains mobile batteries faster than native video playback | Complaints on phones | Measure in S1; default phones to LL-HLS if the difference is large |
| No DRM on the MoQ path | Licensed content cannot use MoQ | DRM streams use LL-HLS only |
| Bandwidth cost at 300k | Losses on large events | Committed CDN volume, own relays, AV1, P2P offload later |
| Small team running three delivery paths | Operational load | Shared packager and observability; Stage stays on LiveKit; our only Stage code is the compositor page (S7) |

## 9. Decisions

Recorded 2026-12-04:

1. **Hosting:** phases 0 and 1 run on the homelab (Kvant). A 1 Gbps uplink serves about 300 viewers at 3 Mbps, enough for spikes and the MVP but not for public launch.
2. **DRM:** none planned. Every stream can use the MoQ tier.
3. **Languages:** Rust for media services, TypeScript for web and player, Go for the control plane alongside Centrifugo.
4. **Chat:** Centrifugo and NATS, not an IRC server. An IRC gateway for bots and third-party clients is optional later work.

Recorded 2026-12-05:

5. **Outside MoQ relay vendor:** Cloudflare, and no other. It will carry viewers outside the LAN.

Open:

1. **Budget** per 1,000 viewer-hours is unknown. Phase 1 measures real bitrates and fallback rates; use those to price phase 3 before committing to relay hardware or CDN contracts.
2. **Restricted streams outside the LAN:** Cloudflare's tokens cannot limit a viewer to one stream. Either only public streams go through it, or we ask Cloudflare for finer scopes.
3. **Recording storage and retention:** S8 proposes a Cloudflare R2 bucket, every rendition, 30 days, under $10 a month at one 3-hour stream a day. See [spikes/s8-recording-storage](../spikes/s8-recording-storage/README.md#what-the-owner-must-decide-or-provide).

## 10. Sources

- MoQ production status and outlook: [Fora Soft, MoQ production status 2026](https://www.forasoft.com/blog/article/media-over-quic-moq-streaming-2026); [Fora Soft, MoQ architecture and status](https://www.forasoft.com/learn/video-streaming/articles-streaming/media-over-quic-moq) (vendor sources; figures unverified)
- Cloudflare MoQ: [MoQ launch post](https://blog.cloudflare.com/moq/), [provisioned relays API](https://blog.cloudflare.com/moq-relays/), [docs](https://developers.cloudflare.com/moq/index.md), [feature matrix](https://developers.cloudflare.com/moq/feature-matrix/), [API use and tokens](https://developers.cloudflare.com/moq/use-the-api/), [Realtime pricing](https://developers.cloudflare.com/realtime/pricing/)
- moq-dev stack: [repository](https://github.com/moq-dev/moq), [docs](https://doc.moq.dev/), [OBS plugin](https://doc.moq.dev/bin/obs), [MoQBS post](https://moq.dev/blog/moqbs), [draft-lcurley-moq-lite-04](https://www.ietf.org/archive/id/draft-lcurley-moq-lite-04.html)
- Object storage (S8, 2026-12-05): [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Backblaze B2 pricing](https://www.backblaze.com/cloud-storage/pricing), [Hetzner Object Storage](https://www.hetzner.com/storage/object-storage/); the rest are listed in [spikes/s8-recording-storage](../spikes/s8-recording-storage/README.md#options)
- IETF formats: [draft-ietf-moq-msf](https://www.ietf.org/archive/id/draft-ietf-moq-msf-01.html), [draft-ietf-moq-cmsf](https://datatracker.ietf.org/doc/html/draft-ietf-moq-cmsf/), [draft-einarsson-moq-locmaf](https://datatracker.ietf.org/doc/html/draft-einarsson-moq-locmaf)
- Browser support: [Safari 26.4 (9to5Mac)](https://9to5mac.com/2026/03/24/apple-details-safari-26-4-with-44-new-features-191-bug-fixes-more/), [Can I use: WebTransport](https://caniuse.com/mdn-api_webtransport), [WebTransport Baseline (WebRTC.ventures)](https://webrtc.ventures/2026/04/webtransport-is-now-baseline-what-it-means-for-real-time-media/)

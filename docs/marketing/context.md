# Zaal marketing context

Prepared: 2026-12-07. Owner: SUBCULT. Status: draft, not approved. Product revision: source commit `03ff4e3` of switch-tv. Deployed revision at tv.subcult.tv: the web app was built from `03ff4e3` on 2026-12-07 (bundle `index-CHoJ6Gdz.js`, checked 2026-12-07). Last journey check: none run for this packet. Unresolved: first-use journey on tv.subcult.tv (owner: SUBCULT).

## Product facts

- Public name and canonical URL: Zaal (Dutch for "hall", said "zahl"), working and repository name switch-tv. The live app is at https://tv.subcult.tv. The product site, https://zaal.subcult.tv, is not deployed yet; do not link it until it is.
- Product category and maturity: live streaming platform from SUBCULT, in development. Run by SUBCULT. The source is public under the AGPL-3.0: https://github.com/subculture-collective/switch-tv.
- One sentence: Zaal is a live streaming platform where the chat sits beside the picture and holds each message until the viewer's video reaches the frame it was sent against.
- Current offer: watching needs no account and has no price (owner brief, 2026-12-07). No prices or tiers exist in the sources and none are stated in this packet. Unresolved: whether any pricing will ever be published (owner: SUBCULT).
- Requirements:
  - Watching: a browser. MoQ where the browser and network support it, LL-HLS otherwise; the player chooses (C-SWITCHTV-01).
  - Chatting: an account, with a password or a passkey (C-SWITCHTV-04).
  - Going live on SUBCULT's instance: a channel set up by SUBCULT first. Each streamer gets their own ingest ports. There is no self-serve sign-up for streaming on the hosted service (owner brief, 2026-12-07).
  - Going live elsewhere: anyone can run the stack from source with `make dev` (README.md, `make dev`).
  - Streaming software: OBS 30 or later over WHIP, or SRT or RTMP. Some OBS builds ship without the WHIP plugin; those use SRT (`services/ingest/README.md`, Streamer settings).
- Primary action and destination: watch a live channel at https://tv.subcult.tv. For streamers, the action is to ask SUBCULT for a channel. Unresolved: the address or form streamers use to ask (owner: SUBCULT).
- Feedback and support destination: https://subcult.tv/support. Not checked from this session.

## Audience and positioning

**Primary audience (hypothesis, not research):** small streamers and communities near SUBCULT who want a room where the chat and the picture line up.

**Job in their words:** no interview or support thread supports a quote. Unresolved: how these streamers describe the problem (owner: SUBCULT).

**Current alternative:** unknown. No evidence about what the audience uses now is in the sources. Unresolved: what the first streamers stream on today (owner: SUBCULT).

**Reason to try this product:** viewers at different delays see each chat message beside the same frame (C-SWITCHTV-02). Streamers can also bring guests on camera and seat a few viewers in the front row (C-SWITCHTV-05).

**Research basis:** explicit hypothesis. The audience line comes from the owner brief of 2026-12-07.

Campaign question: do small streamers and communities near SUBCULT ask for a channel once they see chat held to the picture?

## Voice and visuals

Brand master: `studio/brands/zaal/GUIDE.md`; the pack is pending owner review and is not approved for the website or social posts. Voice source: the "Zaal (switch-tv)" section of `studio/content/VOICE.md`, added 2026-12-07.

- Voice rule with example: the person who set up the room and reads the chat with you. Plain, warm, exact when asked. "Your chat sees what you see." is the tagline.
- Vocabulary to use: room, hall, chat beside the picture, behind live (with a number, as a target), front row, Stage, guests, past broadcasts, in development.
- Wording to avoid and why: "creator", "content", "grow your audience", "engagement", and "real-time" as a selling word, because the voice guide rules them out. No scale claims, no mention of money, payouts or ads, no naming other platforms. Latency is a target, never a promise.
- Palette and typography roles: `studio/brands/zaal/tokens.css` and `tokens.json` (lavender felt, mint tile, Gabarito and Sometype Mono). Pack pending review.
- Approved logo and layouts: none approved yet. The letter-board Z mark and the "tonight's board" layouts exist in `studio/brands/zaal/`; items marked SAMPLE need final copy. Unresolved: owner approval of the pack (owner: SUBCULT).

## Claims and evidence

Register: `studio/content/social/Product Claims Register.md`. Evidence type for all rows: source implementation and documentation at `03ff4e3`. No production journey was observed for this packet.

| ID | Proposed public claim | Evidence / revision / date | Status and qualification | Review trigger |
| --- | --- | --- | --- | --- |
| C-SWITCHTV-01 | A live streaming platform from SUBCULT, in development. Viewers watch over Media over QUIC; where a browser or network cannot use it they get LL-HLS, and the player chooses. | Register; `README.md`, `docs/architecture-plan.md` section on tiers | Supported by source. Say "in development" every time. | Any change to the delivery tiers |
| C-SWITCHTV-02 | The chat sits beside the video and holds each message until the picture reaches the moment it was sent. | Register; `web/chat/README.md` (In step with the video) | Supported by source. Limits: held at most 15 s, then shown ahead of the picture; with no wall clock the chat shows messages as they arrive. Measured on loopback on 2026-12-04, not on a real network. Quote no millisecond figures. | A change to the hold cap or the clock source |
| C-SWITCHTV-03 | Design targets: 0.3 to 1 s behind live on MoQ, 2 to 4 s on LL-HLS. | Register; `docs/architecture-plan.md` targets table | Targets only. Always write "target". Not a measurement of the live service. | Any measurement of the live service |
| C-SWITCHTV-04 | Sign up with a password or a passkey. Go live with a stream key over WHIP (OBS 30 or later), SRT or RTMP. A directory lists live channels with viewer counts. Chat has moderation. | Register; `control/README.md`, `services/ingest/README.md` | Supported by source. Hosted streaming also needs a channel set up by SUBCULT (C-SWITCHTV-10). Some OBS builds lack the WHIP plugin. | A change to ingest protocols or sign-in |
| C-SWITCHTV-05 | A streamer can invite guests into a Stage room to talk on camera; their mix replaces the stream's picture while guests are on. A few viewers per stream (5 by default) can take a front-row seat and watch the Stage room directly. | Register; `control/README.md` (Stage rooms, Front row) | Supported by source. The seat count is the `STAGE_FRONT_ROW_SEATS` default, and a Stage room holds at most 10 participants. Taking a seat needs no account. A viewer over the cap stays on MoQ. | A change to the seat default or room limit |
| C-SWITCHTV-06 | Finished broadcasts are recorded and can be played back with their chat. | Register; `web/chat/README.md` (Beside a recording), `control/README.md` (Past broadcasts) | Supported by source. A recording needs the recorder and a storage bucket to be configured. Unresolved: whether past broadcasts are on at tv.subcult.tv (owner: SUBCULT). | Recorder configuration change |
| C-SWITCHTV-07 | The source is public under the AGPL-3.0. | Register; https://github.com/subculture-collective/switch-tv | Supported. | A change of licence |
| C-SWITCHTV-08 | Watching needs no account. | Owner brief, 2026-12-07; `control/README.md` (front-row seats and chat reading need no session) | Added to the register 2026-12-07. Needs a live check at tv.subcult.tv. Chatting needs an account (C-SWITCHTV-04). | Any change to sign-in rules |
| C-SWITCHTV-09 | Anyone can run Zaal from source with `make dev`. | `README.md` (Run) | Added to the register 2026-12-07. Needs Linux, `make`, `ffmpeg`, Rust, Go and Node. | A change to the requirements |
| C-SWITCHTV-10 | Going live on SUBCULT's instance needs a channel set up by SUBCULT. Each streamer gets their own ingest ports. | Owner brief, 2026-12-07; `services/ingest/README.md` (one set of ports per stream) | Added to the register 2026-12-07. Owner-stated. | Self-serve streaming ships |

**Excluded or planned capabilities:** scale of any kind (300,000 viewers is a planning target and stays out of copy); latency as a promise; prices, payouts and ads; self-serve streaming on the hosted service; the product site until it is deployed; comparisons with other platforms.

**Unresolved facts:**
- Unresolved: whether past broadcasts are on at tv.subcult.tv (owner: SUBCULT).
- Unresolved: how a streamer asks for a channel (owner: SUBCULT).
- Unresolved: how many channels SUBCULT can set up in the next 30 days (owner: SUBCULT).
- Unresolved: whether https://subcult.tv/support resolves and who answers it (owner: SUBCULT).

Source implementation, test results, production deployment and an observed user journey support different claims. Here only source and documentation were read. An unresolved claim stays out of public copy until its owner supplies evidence.

## Demonstration and measurement

First-use journey (viewer): open https://tv.subcult.tv → pick a live channel from the directory → watch, with chat beside the picture. Chatting adds sign-up with a password or passkey.

Evidence: none captured for this packet. Unresolved: a dated run of this journey on tv.subcult.tv, with the date, result and browser (owner: SUBCULT).

Primary campaign outcome: a small streamer or community asks SUBCULT for a channel. Numerator: distinct streamers or communities that ask. Denominator: those contacted or reached by a post that names the ask. Window: the 30 days in the packet. Measurement source: SUBCULT's inbox and a hand-kept log; no analytics source exists for the ask. Unresolved: the inbox or form to count (owner: SUBCULT).

Secondary signals, if measurable: opens of the watch page and chat sign-ups from campaign links. Measurement source: unavailable until link tracking or a referral count exists. Unresolved: whether tv.subcult.tv can count visits by referrer (owner: SUBCULT).

Baseline: not yet measured. Next experiment decision: at day 30, continue if at least one streamer asks for a channel after seeing the demo; change the message if viewers watch but no streamer asks; stop if neither happens. The threshold is a starting point, to be reset from the observed baseline.

Use this context to complete the [packet](packet.md).

# Zaal marketing packet

Status: approved by the owner on 2026-12-07; nothing posted, scheduled or sent. Owner: SUBCULT. Based on [product context](context.md). Campaign: introduction of Zaal to small streamers and communities near SUBCULT. All "Unresolved" items must be settled or removed before publication.

## One-page product brief

**Headline:** Your chat sees what you see.

Viewers of one stream sit at different delays. Chat usually ignores that, so a joke can land before the thing it is about.

Zaal is a live streaming platform from SUBCULT, in development. Chat sits beside the picture. The chat panel holds each message until the viewer's video reaches the frame it was sent against, so a viewer a little behind and a viewer a few seconds behind see it beside the same frame (C-SWITCHTV-02). The design target is 0.3 to 1 s behind live on the main tier and 2 to 4 s on the fallback; these are targets, not measurements of the live service (C-SWITCHTV-03).

Streamers go live from OBS over WHIP, or with SRT or RTMP. A streamer can bring guests on camera into a Stage room, and a few viewers, five by default, can take a front-row seat and watch that room directly (C-SWITCHTV-04, C-SWITCHTV-05). Finished broadcasts are kept and play back with their chat (C-SWITCHTV-06). The source is public under the AGPL-3.0 (C-SWITCHTV-07).

Watching needs no account and has no price. Chatting needs an account with a password or a passkey. Going live on SUBCULT's instance needs a channel that SUBCULT sets up for you; there is no self-serve sign-up for streaming yet. You can also run the stack yourself from the source.

**Next step:** watch at https://zaal.subcult.tv, or ask SUBCULT for a channel. Unresolved: the address for channel requests (owner: SUBCULT). **Contact:** https://subcult.tv/support.

## Landing page and short descriptions

The product site and the app share https://zaal.subcult.tv since 2026-12-07; zaal.subcult.tv is retired.

- Hero: Your chat sees what you see.
- Supporting copy: Zaal is live streaming from SUBCULT, in development. Chat sits beside the picture and shows each message with the frame it was sent against.
- Primary button: Watch a live channel (https://zaal.subcult.tv)
- Section 1, chat that lines up: Everyone in the room reads the same line beside the same frame, whether they are a fraction of a second behind live or a few seconds. Messages are held at most 15 seconds, then shown ahead of the picture rather than late. (C-SWITCHTV-02)
- Section 2, a bigger room: Bring guests on camera into a Stage room. While they are on, their mix replaces the stream's picture. Five viewers by default take a front-row seat and watch the room directly. (C-SWITCHTV-05)
- Section 3, going live: OBS 30 or later over WHIP, or SRT or RTMP, with a stream key. Set keyframes to one second. SUBCULT sets up your channel first. (C-SWITCHTV-04)
- Section 4, afterwards: Finished broadcasts are recorded and play back with their chat. (C-SWITCHTV-06)
- Evidence: a real capture of a chat message appearing beside its frame, from the demo below. Unresolved: the capture (owner: SUBCULT). Until it exists, the page shows no demonstration.
- Final action: Watch a live channel (https://zaal.subcult.tv). Streamers who want a channel: ask SUBCULT. The source is at https://github.com/subculture-collective/zaal, AGPL-3.0.
- Profile bio: Zaal, live streaming from SUBCULT, in development. Chat beside the picture, held to the frame. zaal.subcult.tv
- Directory description: Zaal is a live streaming platform for small streamers and the people who watch them. Chat is held to the frame on screen; guests join on camera in Stage rooms. In development; run by SUBCULT; source public under the AGPL-3.0.
- Page title: Zaal: live streams with chat that matches the picture
- Meta description: Zaal is SUBCULT's live streaming platform, in development. Chat sits beside the picture and shows each message with the frame it was sent against.

## FAQ

1. **What does it do?** It streams live video with chat beside it. The chat holds each message until your video reaches the frame it was sent against. Streamers can bring guests on camera, and finished broadcasts play back with their chat.
2. **Who is it for?** This is a hypothesis, not research: small streamers and communities near SUBCULT who want a room where chat and picture line up. Anyone can watch.
3. **What does it cost and what do I need?** Watching needs a browser and no account, and has no price. Chatting needs an account with a password or a passkey. Going live on SUBCULT's instance needs a channel SUBCULT sets up for you. To run it yourself, you need Linux, `make`, `ffmpeg`, Rust, Go and Node, and the README's `make dev`.
4. **How do I complete the first task?** Viewer: open https://zaal.subcult.tv, choose a live channel, watch. Streamer: ask SUBCULT for a channel; SUBCULT gives you a stream key and your own ports. In OBS 30 or later, choose the WHIP service, enter the address and key, set the keyframe interval to 1 s and B-frames to 0. Where your OBS build has no WHIP plugin, use SRT. Unresolved: a checked run of these steps on the hosted service (owner: SUBCULT).
5. **What are its limits?** It is in development. Latency numbers are design targets: 0.3 to 1 s behind live on MoQ, 2 to 4 s on LL-HLS. Chat sync was measured on one machine, not on real networks. If the stream carries no wall clock, chat shows messages as they arrive. A Stage room holds at most 10 participants, and five viewers by default take front-row seats; the rest watch on MoQ or LL-HLS. Hosted streaming is set up by SUBCULT by hand.
6. **Where do I get help?** https://subcult.tv/support. Unresolved: who answers it and how fast (owner: SUBCULT).

## Channel copy

Channels chosen: a short post, a demo thread, a community introduction, a newsletter note and personal outreach. Personal outreach is included because a streamer cannot go live without SUBCULT setting up a channel, so the first contact is a person writing to a person. All copy is draft. Unresolved: which accounts, communities and mailing list exist and may carry it (owner: SUBCULT).

**Short social post:** Your chat sees what you see. Zaal is live streaming from SUBCULT, in development: each chat message waits until your video reaches the frame it was sent against. Watch a channel at https://zaal.subcult.tv

**Demo thread:**

1. A chat message appears beside the frame it was sent against. Two viewers, one a little behind the other, see it beside the same frame. (Needs the capture; do not post without it.)
2. How it works: the chat service stamps each message when it arrives. The player knows when the frame on screen was placed on the stream's clock. The chat panel waits until the two match.
3. A limit: messages wait at most 15 seconds. After that they show ahead of the picture, because a late answer is worse than an early one. Latency is a design target (0.3 to 1 s behind live on the main tier), not a measurement of the live service.
4. Zaal is in development and run by SUBCULT. Watch at https://zaal.subcult.tv. The source is public under the AGPL-3.0: https://github.com/subculture-collective/zaal

**Community introduction:** Unresolved: the community and its link rules (owner: SUBCULT). I work with SUBCULT, the collective that makes Zaal. Chat on most streams runs ahead of or behind the picture, depending on each viewer's delay. Zaal is a live streaming platform, in development, that holds each message until your video reaches the frame it was sent against. It runs on SUBCULT's own server and we set up each streamer's channel by hand. If you stream, or run a channel with a chat, what would you want to see on screen to trust that it lines up? https://zaal.subcult.tv

**Newsletter:** Subject: Chat that waits for the picture. Body: Most live chats run on their own clock, so the room reads a joke before it reaches your screen. Zaal, SUBCULT's live streaming platform, holds each message until your video reaches the frame it was sent against. It is in development, and we set up channels by hand. You can watch without an account at https://zaal.subcult.tv. If you stream and want a channel, write to us. Unresolved: the reply address (owner: SUBCULT).

**Personal outreach:** Subject: A room for your stream where chat lines up with the picture. Hi, Unresolved: the recipient and the real reason for contacting them (owner: SUBCULT). Zaal is SUBCULT's live streaming platform, in development. Chat sits beside the picture and shows each message with the frame it was sent against, and you can bring guests on camera. We would set up a channel for you, with a stream key, and you would go live from OBS. Would you try one stream and tell us what you saw in the chat? Unresolved: the sender's name and role (owner: SUBCULT). https://zaal.subcult.tv

Check destination format limits and community rules when adapting.

## Demo and media brief

Goal: show one chat message appearing beside the frame it was sent against, for two viewers at different delays. Source environment: https://zaal.subcult.tv with a channel SUBCULT has set up, or a local `make dev` stack with `make chat` and `make control` (the README's Run section). Prerequisites: a live stream with a wall clock, two signed-in viewers on different delays, an OBS or ffmpeg source. Unresolved: which environment the capture uses and who runs it (owner: SUBCULT).

| Segment | Actual capture | Caption or narration |
| --- | --- | --- |
| Opening | The watch page with a live stream and chat beside it, in the first seconds | Your chat sees what you see. |
| Action | A viewer sends a message; a second viewer, a few seconds further behind, has the same page open | The message waits until each viewer's video reaches that frame. |
| Result | The message appears beside the same frame on both screens | Same line, same frame, different delays. |
| Close | Zaal end card with the address | In development. Watch at zaal.subcult.tv |

Required assets: one screen recording of the sequence above, two stills from it, a share card and a profile image from the Zaal brand pack (`studio/brands/zaal/social/`), once the owner approves the pack. Record original paths, capture date, rights, attribution, captions, final alt text and export filenames. Unresolved: none of these exist yet (owner: SUBCULT). Keep any mockup visibly marked as a mockup; it cannot prove the feature works.

## 30-day execution sheet

Start date/timezone: Unresolved: start date and timezone (owner: SUBCULT). Owner: SUBCULT. Weekly time: Unresolved (owner: SUBCULT). Spend limit: none set; this plan needs no spend. Selected channels and reason: a short post, a demo thread, a community introduction, a newsletter note and personal outreach, because the audience is small and near SUBCULT, and each new streamer needs a person to set up their channel.

| Period | Work | Owner | Completion evidence | Next decision |
| --- | --- | --- | --- | --- |
| Week 1 | Check first use on zaal.subcult.tv, resolve the claims table, capture the demo, check destinations | SUBCULT | Dated journey check; demo files with rights and alt text; owner approval of the brand pack | Ready, or fix first |
| Week 2 | Share the demo thread and the short post; send the first personal outreach; answer feedback | SUBCULT | Post links; notes on replies | What to test: demo versus outreach |
| Week 3 | Adapt the message to the community introduction and newsletter note | SUBCULT | The variant and any replies | What to change in the message |
| Week 4 | Review asks for channels, feedback and time spent | SUBCULT | Dated readout | Continue, change or stop |

Weekly log: date, channel and link, copy variant, destination, impressions (unavailable unless the channel reports them), visits (unavailable until referral counts exist), defined product action (a streamer or community asks for a channel), distinct feedback, issue, next decision. Mark missing measures as unavailable. Choose targets from the observed baseline; views alone do not establish adoption. Baseline: not yet measured.

## Publication readiness

- [ ] Claims map to the context; every claim has a source and pricing is not mentioned.
- [ ] One complete first-use journey passes on zaal.subcult.tv.
- [ ] The product site is deployed before any copy links to https://zaal.subcult.tv.
- [ ] All "Unresolved" items are settled or removed.
- [ ] The brand pack is approved; media, captions, rights, alt text and links are checked.
- [ ] A named owner has approved each piece and can handle replies.
- [ ] Sending, scheduling or publishing has the required authorization.

# Spike S7: LiveKit and the Stage compositor

Issue #60 (G1). Run on 2026-12-05 on Kvant, on loopback and between two network namespaces with `tc netem`. Nothing was deployed as a service and no firewall changed.

Question: can self-hosted LiveKit give guests under 300 ms with each other, and which compositor feeds our ingest with the least added latency and no second encode beyond the mix: LiveKit Egress, a GStreamer pipeline, or a WHIP output from the room?

## Decision

1. **Run LiveKit ourselves**, one `livekit-server` 1.13 process on Kvant, single node, no Redis. Guests reach each other in 36–50 ms on loopback, and in 102–249 ms when each guest is 25–100 ms from the server. By these numbers the 300 ms target holds while each guest is within about 125 ms one way of the server with no loss, or about 85 ms with 1–3% loss.
2. **Mix in a browser we run: a headless Chromium page that joins the room, draws the guests and sends the result over WHIP to the existing ingest (`moq import webrtc`).** A guest reached a MoQ viewer in 100 ms median, 62–64 ms of it after the compositor. It costs 0.7 of a core and about 1 GB per live room at 720p30. Chrome's encode is the only encode between the guests and the ingest; the transcoder adds only the lower rungs. It needs one fix first: the ingest must ask Chrome for a keyframe every second, or late viewers download the whole stream before they see it live. A 20-line patch to the WHIP importer did that here ([Cold joins](#cold-joins)).
3. **Do not use LiveKit Egress for the live mix.** It worked, but a guest reached the viewer 1.53–1.55 s later, 1.5 s of it inside Egress. It also needs Redis, a 3.8 GB image with Chrome and the `SYS_ADMIN` capability, and reserves 4 cores per mix.
4. **Do not use a GStreamer pipeline now.** It was the cheapest at 0.4 of a core, and 465 ms from guest to viewer over SRT, but the LiveKit source is not packaged anywhere: we built gst-plugins-rs ourselves. `gst-launch` cannot follow guests joining and leaving or lower the 200 ms receive buffer, so it would need a Rust application of our own.

There is no "WHIP output from the room" in LiveKit itself. Egress sends RTMP, SRT, HLS, files or WebSocket audio, and LiveKit serves no WHEP. A WHIP output means a participant that sends one, which is what option 2 is.

What phase 2 issues inherit:

- #62 runs `livekit-server` with [livekit.yaml](livekit.yaml)'s interface and IP filters set to the LAN address. Ports are under [What running LiveKit costs](#what-running-livekit-costs).
- #66 builds the compositor from [page/main.ts](page/main.ts) (`role=compositor`) and runs one headless Chromium per live room. Before it, add [moq-webrtc-keyframe.patch](../../scripts/moq-webrtc-keyframe.patch) to `scripts/install-moq.sh` and offer it upstream to moq-dev; see [Cold joins](#cold-joins).

## Results

All times are milliseconds, median / p95, unless stated. Video is 1280x720 at 30 fps from each guest, VP8 with simulcast (the livekit-client defaults), up to 2.5 Mbps. Every run took 60 s of samples after 10 s to settle.

### Guest to guest

Each guest draws its wall clock into its frame as a barcode and plays a 1 kHz beep on every whole second. The other guest reads the barcode from each received frame and the beep's onset from the received audio. Both pages share one clock.

On loopback ([run.sh](run.sh) `mesh`, 3 runs):

| Run | Video a→b | Video b→a | Audio a→b | Audio b→a |
| --- | --------- | --------- | --------- | --------- |
| 1   | 50 / 52   | 36 / 52   | 61 / 76   | 70 / 82   |
| 2   | 50 / 53   | 36 / 52   | 48 / 60   | 54 / 66   |
| 3   | 50 / 52   | 50 / 52   | 54 / 62   | 77 / 85   |

Through netem ([netem.sh](netem.sh), one run per cell). Both guests sit behind the same link, so a frame crosses it twice: "50 ms" stands for two guests each 50 ms one way from the server.

| netem, each direction   | Video             | Audio                   | Receive jitter buffer | Frame rate |
| ----------------------- | ----------------- | ----------------------- | --------------------- | ---------- |
| 25 ms                   | 102 / 103         | 96–119                  | 8 ms                  | 29–30      |
| 50 ms                   | 134–135 / 150–151 | 134–168                 | 9–10 ms               | 23–29      |
| 100 ms                  | 235–249 / 252–270 | 268–274                 | 8–18 ms               | 25–27      |
| 50 ms, 1% loss (2 runs) | 218–220 / 235–253 | 135–156                 | 79–86 ms              | 21–24      |
| 50 ms, 3% loss          | 218–219 / 267–269 | 136–138 (p95 up to 290) | 105–106 ms            | 16         |

Video arrives in about 50 ms plus the two one-way delays. Loss adds about 80 ms of jitter buffer; at 3% loss the picture keeps its delay but drops to about 16 fps.

### Room to viewer

Each path ran the same two guests, a compositor, our ingest (`services/ingest/ingest.sh`), the relay and the watch page, all on loopback. The viewer read the left guest's barcode from the player canvas. The browser compositor also draws its own clock along the bottom of the mix, which separates the time before the compositor from the time after it.

| Compositor                                         | Into ingest         | Guest → viewer        | Compositor → viewer   | CPU             | Memory      |
| -------------------------------------------------- | ------------------- | --------------------- | --------------------- | --------------- | ----------- |
| Browser page, WHIP (3 runs)                        | `moq import webrtc` | 100 / 117–263         | 62–64 / 79–83         | 0.69–0.72 cores | 955–970 MiB |
| Egress 1.15.0 web egress of the same page (2 runs) | SRT, 120 ms         | 1534–1554 / 1632–1665 | 1499–1510 / 1599–1614 | 0.94–1.13 cores | 1.9–2.9 GiB |
| Egress, ingest SRT latency 20 ms                   | SRT                 | 1551 / 1631           | 1513 / 1598           | 1.01 cores      | 2.6 GiB     |
| GStreamer 1.26.2, `livekitwebrtcsrc` (2 runs)      | SRT, 120 ms         | 464–465 / 481–484     | not drawn             | 0.40–0.42 cores | 392–421 MiB |
| GStreamer, ingest SRT latency 20 ms                | SRT                 | 447 / 503             | not drawn             | 0.46 cores      | 310 MiB     |

- CPU and memory are the compositor alone: the browser's process tree for the page (resident memory, so shared pages count more than once), or the container's cgroup for Egress (which includes Egress's own service and its page cache) and GStreamer. The guests, relay and viewer are not counted.
- The SRT senders kept their own default latency (125 ms in GStreamer's `srtsink`, which Egress also uses), and SRT uses the larger of the two ends, so lowering only the ingest's setting changed little.
- In the GStreamer path the 200 ms default receive buffer of `webrtcbin` is a likely large share. `livekitwebrtcsrc` does not expose it to `gst-launch`.
- The Egress delay is after its Chrome renders the page: the compositor's own clock is already 1.5 s old at the viewer. We did not try Egress's `latency` settings, which its source says "may break the service".

LiveKit itself used 0.035 of a core and about 100 MiB with two guests.

### Through the transcoder

One browser-compositor run had the transcoder (`services/transcode/transcode.sh`, VA-API) on the mixed broadcast, with the viewer at 640 px wide. The player still chose the 720p rung, which is the source passed through, and read 100 / 117, as without it. The transcoder made its 480p and 360p rungs. [services/transcode](../../services/transcode/README.md#added-latency) measured a rung frame arriving 4–5 ms after its source frame, and 0–33 ms added glass to glass, so a viewer on a lower rung should see about 100–135 ms.

### Cold joins

After each run's window, ten fresh viewers joined one after another, 0.7–2 s apart. "Age" is how old the first frame they showed was; "live" is the time from navigation until a frame within 50 ms of the steady delay.

| Path                                                                            | First frame after navigation | Age of first frame                    | Live after navigation |
| ------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------- | --------------------- |
| Browser compositor, pinned ingest                                               | 98–123 ms                    | 18.0–32.0 s, growing with each viewer | 349–530 ms            |
| Browser compositor, ingest with [the keyframe patch](../../scripts/moq-webrtc-keyframe.patch) | 95–120 ms                    | 103–187 ms (one 856 ms)               | 98–123 ms             |
| Egress                                                                          | 126–167 ms                   | 1.5–2.3 s                             | 135–238 ms            |
| GStreamer over SRT                                                              | 94–115 ms                    | 455–939 ms                            | 105–120 ms            |

Chrome's encoder sends a keyframe at the start and then only when the receiver asks. The pinned ingest asks only when a stream starts or its timeline steps, so the mix becomes one MoQ group that grows for the whole stream. Every new viewer downloads and decodes it from the start before catching up: about 0.5 s after 30 s, and 1 s after 60 s in a longer run. An hour in, a viewer could not join in reasonable time. Egress and GStreamer key every second, as set.

The patch makes the WHIP importer ask for a keyframe (RTCP PLI) when a video line has gone 1 s without one, at most once a second. It is 20 lines in `rs/moq-webrtc/src/session.rs`, applied on top of [scripts/moq-srt-send-time.patch](../../scripts/moq-srt-send-time.patch). With it the steady delay was 105 / 132, as before. It also fixes the 4 s groups that a browser WHIP streamer sent in [S3](../s3-pipeline/README.md). It asks only publishers that negotiated PLI. Not tested: OBS over WHIP, which keys on its own schedule, and the patch under packet loss. It belongs upstream in moq-dev.

## What running each option costs

### What running LiveKit costs

- One static binary (`livekit-server` 1.13.11, Apache-2.0), configured by one YAML file and an API key and secret. A single node needs no Redis. The control plane mints join tokens with that secret (#62).
- Ports, from [LiveKit's firewall docs](https://docs.livekit.io/transport/self-hosting/ports-firewall/):

  | Port                                 | Purpose                                                                                 | Open to guests        |
  | ------------------------------------ | --------------------------------------------------------------------------------------- | --------------------- |
  | 7880/tcp (`port`)                    | API and signalling WebSocket; put it behind TLS (Caddy or the tunnel)                   | Through the TLS proxy |
  | 7882/udp (`rtc.udp_port`)            | All WebRTC media on one UDP port                                                        | Yes                   |
  | 7881/tcp (`rtc.tcp_port`)            | WebRTC over TCP when UDP is blocked                                                     | Yes                   |
  | 3478/udp, 5349/tcp or 443 (`turn.*`) | Embedded TURN, for guests behind strict firewalls; needs its own domain and certificate | Optional              |

  Without `rtc.udp_port` LiveKit uses 50000–60000/udp, two ports per participant.
- By default LiveKit binds its UDP port on every interface and advertises every address, including Docker bridges and the tailnet. [livekit.yaml](livekit.yaml) limits it with `rtc.interfaces` and `rtc.ips`; production should do the same with the LAN address. `rtc.tcp_port` still listened on all addresses.
- Opening these ports on Kvant, and whether guests outside the LAN come through the tunnel or a forwarded port, is the human checkpoint in #62.

### The browser compositor

- One headless Chromium per live room, kept up by a small supervisor that restarts it and tells the ingest to switch back to the streamer's own feed (#66). No new infrastructure: it sends WHIP to the ingest we already run.
- 0.7 of a core per room at 720p30 with Chrome's software H.264; a 1080p mix will cost more.
- The layout is a web page, so changing it is front-end work.
- Chromium updates arrive with Playwright, as the e2e suite's already do.
- Chrome adapts its encode to CPU and bandwidth. #66 should set `degradationPreference: "maintain-resolution"` on the sender and watch for resolution drops.

### LiveKit Egress

- A Redis shared with `livekit-server`, and the `livekit/egress` container: 3.8 GB, Chrome, PulseAudio and an X server inside, `SYS_ADMIN`.
- By default it reserves 4 cores per web or room-composite egress (`cpu_cost`), so a 24-core host admits about 4 live mixes at its 80% ceiling. It used about 1 core here.
- Outputs RTMP, SRT, HLS, files and WebSocket audio. No WHIP.
- Its x264 runs `veryfast` without `zerolatency`, behind a 2 s default jitter buffer and a 3 s pipeline latency setting (`pkg/config/service.go`).

### GStreamer

- `livekitwebrtcsrc` is in gst-plugins-rs, which Debian 13 does not package and the Egress image does not contain. We built `gst-plugin-webrtc` 0.14.5 with the `livekit` feature on Debian 13's GStreamer 1.26.2 ([Dockerfile](gst/Dockerfile)): 2 minutes of compile, a 4.7 GB build image. It pins `livekit-protocol` below 0.3.4; it worked with server 1.13.11 here.
- The `gst-launch` line in [run.sh](run.sh) links a fixed two guests. Guests joining and leaving, layout changes and the receive buffer all need an application.
- Its WHIP sink (`whipclientsink`) connected to our ingest but no media flowed: libnice gathers no loopback candidates and the sink asks Google's STUN server by default, so it offered addresses a loopback-bound ingest cannot reach. Fed pre-encoded H.264 it also dropped every frame waiting for a keyframe. We used SRT instead.

## Method

- **Versions.** livekit-server 1.13.11 and `lk` 2.20.2 (release binaries, SHA-256 checked), livekit-client 2.25.0, livekit/egress v1.15.0 (`sha256:ac244a40…`), gst-plugins-rs 0.14.5 (`a18c320`) on GStreamer 1.26.2, Chromium 156.0.8078.4 headless (Playwright 1.64.1), moq-relay and `moq` at the pinned `650aae7` plus patch.
- **Guests** are [page/main.ts](page/main.ts) with `role=guest`: a 1280x720 canvas at 30 fps with the name, a moving square and a 32-block barcode along the bottom (the encoding of [S1 part 3](../s1-impairment/README.md#method)), sent with `canvas.captureStream`. A receiver reads the barcode in `requestVideoFrameCallback`, so each sample is one frame shown. Accuracy is about one frame, ±33 ms; the bimodal 36 and 50 ms medians on loopback are that quantisation.
- **Audio** is a 100 ms 1 kHz tone scheduled on each whole second of the sender's wall clock and detected by an analyser polled every 2 ms. Accuracy is about ±10 ms.
- **Browser compositor** is the same page with `role=compositor`: it subscribes to every guest, draws them side by side at 640x360 each, mixes their audio with Web Audio, and sends one H.264 track and one Opus track over WHIP. It ran in its own Chromium so its CPU could be measured.
- **Egress** ran as a web egress of that page without `whip=`, to 1280x720 at 30 fps, 4 Mbps, keyframe every 1 s, over SRT to the ingest. A room-composite egress would put LiveKit's own template in place of our page; it goes through the same pipeline.
- **GStreamer** ran `livekitwebrtcsrc ! compositor ! x264enc tune=zerolatency speed-preset=veryfast ! mpegtsmux ! srtsink`, with an `audiomixer` and AAC alongside.
- **Viewer** is the watch page (`web/`, built with the relay URL), reading the player's canvas once per animation frame, as in S1.
- **Load.** Kvant is shared. The runs in the tables had a load average of 10–16 on 24 cores. An earlier attempt at a load of 60–80 gave 9–20 fps and 200–400 ms guest to guest; it was discarded.

## Not established

- Real guests on other machines, Wi-Fi or mobile networks; Safari or Firefox guests; real cameras. Everything here ran in one Chromium on one host.
- More than two guests, or rooms with more than one subscriber per guest.
- Guest-to-guest delay with H.264 guests, or with simulcast off.
- How the mix should hand the broadcast back to the streamer's own feed without restarting it (#66).
- Whether the streamer joins the room from a browser or sends OBS into it. The second needs LiveKit Ingress, another service.
- TURN, and LiveKit behind the Cloudflare tunnel.
- GStreamer with a tuned receive buffer and an application that follows the room.

## Reproduce

```sh
scripts/install-moq.sh
(cd web && npm ci && npx playwright install chromium)
(cd spikes/s7-stage && npm ci)

# LiveKit binaries into .tools/livekit
mkdir -p .tools/livekit/server .tools/livekit/lk && cd .tools/livekit
gh release download v1.13.11 -R livekit/livekit -p 'livekit_1.13.11_linux_amd64.tar.gz'
gh release download v2.20.2 -R livekit/livekit-cli -p 'lk_2.20.2_linux_amd64.tar.gz'
tar -xzf livekit_1.13.11_linux_amd64.tar.gz -C server && tar -xzf lk_2.20.2_linux_amd64.tar.gz -C lk
cd ../..

# Images for the egress and gst paths
docker pull livekit/egress:v1.15.0
docker build -t s7-gst-livekit:0.14.5 spikes/s7-stage/gst

# One path per run; results in .tools/s7/result-<label>.json
run() { systemd-run --user --scope --slice=batch.slice spikes/s7-stage/run.sh "$@"; }
run mesh
run whip
run egress
run gst-srt
S7_JOINS=10 S7_WINDOW=20 run whip joins-whip
S7_TRANSCODE=1 S7_JOINS=10 run whip whip-transcode
# The keyframe patch: apply it to a copy of .tools/src/moq after scripts/install-moq.sh,
# build moq-cli as that script does, then
S7_INGEST_MOQ=/path/to/patched/moq S7_JOINS=10 run whip joins-whip-pli
systemd-run --user --scope --slice=batch.slice spikes/s7-stage/netem.sh d25 d50 d100 d50l1 d50l3
node spikes/s7-stage/summarize.mjs .tools/s7/result-*.json
```

Each run makes a fresh API secret in `.tools/s7/keys`. Join tokens signed with it appear in `measure.mjs`'s arguments and the pages' URLs on the local host; they expire after an hour.

`run.sh gst` tries the GStreamer WHIP sink and shows the failure above.

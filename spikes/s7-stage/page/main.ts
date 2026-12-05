// Spike S7 page. One page, three roles, chosen by ?role=:
//
//   guest       draws its wall clock into every frame as a barcode, publishes that
//               canvas and a tone to the LiveKit room, and measures the delay of
//               every other guest's video and audio.
//   compositor  subscribes to every guest, draws them side by side on a 1280x720
//               canvas with its own clock along the bottom, mixes their audio,
//               and sends the result to our ingest over WHIP (?whip=). Without
//               ?whip= it only renders, for LiveKit Egress to capture.
//
// Barcode: 32 blocks in a row, as in spikes/s1-impairment. Bits 0-23 are
// Date.now() mod 2^24, least significant on the left; bits 24-31 are the XOR of
// the three value bytes and 0xA5. A guest draws it 40 px high along the bottom of
// its 1280x720 frame, so in the composite, at half scale, it is 20 px high.
//
// Audio: a guest plays a 1 kHz tone for 100 ms starting at every whole second of
// its wall clock. A receiver reports the time from that second to the tone's
// onset in the received audio.
import {
  LocalAudioTrack,
  LocalVideoTrack,
  type RemoteParticipant,
  type RemoteTrack,
  Room,
  RoomEvent,
  Track,
} from "livekit-client";

const W = 1280;
const H = 720;
const q = new URLSearchParams(location.search);
const role = q.get("role") ?? "guest";
const name = q.get("name") ?? role;

type Sample = [number, number | null]; // [Date.now(), delay ms or null]
const state = {
  role,
  joined: false,
  whip: "" as string,
  video: {} as Record<string, Sample[]>,
  audio: {} as Record<string, number[]>,
  inbound: {} as Record<string, unknown>,
  errors: [] as string[],
};
(window as unknown as { __s7: typeof state }).__s7 = state;
addEventListener("error", (e) => state.errors.push(String(e.message)));
addEventListener("unhandledrejection", (e) => state.errors.push(String(e.reason)));

export function drawClock(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  now: number,
) {
  const value = now % 16777216;
  const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
  const word = (value | (check << 24)) >>> 0;
  const block = width / 32;
  for (let i = 0; i < 32; i++) {
    ctx.fillStyle = (word >>> i) & 1 ? "#fff" : "#000";
    ctx.fillRect(x + i * block, y, block, height);
  }
}

/** Reads a barcode from one row of RGBA pixels that spans exactly its 32 blocks. */
export function readClock(row: Uint8ClampedArray, width: number): number | null {
  let word = 0;
  for (let i = 0; i < 32; i++) {
    const green = row[Math.floor(((i + 0.5) * width) / 32) * 4 + 1];
    if (green > 80 && green < 175) return null;
    if (green >= 175) word = (word | (1 << i)) >>> 0;
  }
  const value = word & 0xffffff;
  const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
  return check === word >>> 24 ? value : null;
}

const age = (value: number, now: number) => {
  const d = ((now % 16777216) - value + 16777216) % 16777216;
  return d > 60000 ? null : d;
};

function canvas(): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const el = document.createElement("canvas");
  el.width = W;
  el.height = H;
  document.body.appendChild(el);
  const ctx = el.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  return [el, ctx];
}

function hue(text: string) {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

/** Joins the room. Handlers go on before connecting, or tracks already published are missed. */
async function join(setup: (room: Room) => void): Promise<Room> {
  const room = new Room({ adaptiveStream: false, dynacast: false });
  setup(room);
  await room.connect(q.get("lk") ?? "", q.get("token") ?? "", { autoSubscribe: true });
  state.joined = true;
  return room;
}

/** Calls fn for every frame of a remote video, with a reader for one row of it. */
function onFrames(
  video: HTMLVideoElement,
  fn: (row: (x: number, y: number, w: number) => Uint8ClampedArray | null) => void,
) {
  const strip = new OffscreenCanvas(W, 1).getContext("2d", { willReadFrequently: true });
  if (!strip) throw new Error("no 2d context");
  const row = (x: number, y: number, w: number) => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return null;
    strip.drawImage(video, x * vw, y * vh, w * vw, 1, 0, 0, W, 1);
    return strip.getImageData(0, 0, W, 1).data;
  };
  const tick = () => {
    fn(row);
    video.requestVideoFrameCallback(tick);
  };
  video.requestVideoFrameCallback(tick);
}

/** Onset of each tone burst: delay from the whole second it was scheduled on. */
function onTones(ctx: AudioContext, stream: MediaStream, report: (ms: number) => void) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  let quietSince = 0;
  let on = false;
  setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v));
    const now = Date.now();
    if (peak > 0.1 && !on && now - quietSince > 300) {
      on = true;
      const ms = now % 1000;
      report(ms > 900 ? ms - 1000 : ms);
    } else if (peak < 0.02 && on) {
      on = false;
      quietSince = now;
    }
  }, 2);
}

async function guest() {
  const [el, ctx] = canvas();
  const h = hue(name);
  const draw = () => {
    const now = Date.now();
    ctx.fillStyle = `hsl(${h} 50% 30%)`;
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "#fff";
    ctx.font = "bold 96px monospace";
    ctx.fillText(name, 60, 160);
    ctx.font = "bold 64px monospace";
    ctx.fillText((now / 1000).toFixed(3), 60, 300);
    // Something that moves, so the encoder is not idle.
    ctx.fillStyle = "#fc0";
    ctx.fillRect(((now / 4) % (W - 120)) | 0, 400, 120, 120);
    drawClock(ctx, 0, H - 40, W, 40, now);
    requestAnimationFrame(draw);
  };
  draw();

  // A tone burst on every whole second of the wall clock.
  const audio = new AudioContext({ sampleRate: 48000 });
  const osc = audio.createOscillator();
  osc.frequency.value = 1000;
  const gain = audio.createGain();
  gain.gain.value = 0;
  const out = audio.createMediaStreamDestination();
  osc.connect(gain).connect(out);
  osc.start();
  setInterval(() => {
    const { contextTime, performanceTime } = audio.getOutputTimestamp();
    if (contextTime === undefined || performanceTime === undefined) return;
    const nowWall = performance.timeOrigin + performanceTime;
    const next = Math.ceil(nowWall / 1000) * 1000;
    if (next - nowWall > 450) return; // schedule only the next second
    const at = contextTime + (next - nowWall) / 1000;
    if (at <= audio.currentTime) return;
    gain.gain.cancelScheduledValues(at);
    gain.gain.setValueAtTime(0.8, at);
    gain.gain.setValueAtTime(0, at + 0.1);
  }, 250);

  const listen = new AudioContext({ sampleRate: 48000 });
  const room = await join((room) => room.on(RoomEvent.TrackSubscribed, subscribed));
  const codec = (q.get("codec") ?? "vp8") as "vp8" | "h264";
  await room.localParticipant.publishTrack(
    new LocalVideoTrack(el.captureStream(30).getVideoTracks()[0]),
    {
      source: Track.Source.Camera,
      videoCodec: codec,
      simulcast: q.get("simulcast") !== "0",
      videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 30 },
    },
  );
  await room.localParticipant.publishTrack(new LocalAudioTrack(out.stream.getAudioTracks()[0]), {
    source: Track.Source.Microphone,
    dtx: false,
    red: false,
  });

  function subscribed(track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) {
    const who = participant.identity;
    if (track.kind === Track.Kind.Video) {
      const video = track.attach() as HTMLVideoElement;
      video.muted = true;
      document.body.appendChild(video);
      state.video[who] = [];
      onFrames(video, (row) => {
        const data = row(0, 700 / 720, 1);
        const now = Date.now();
        const value = data && readClock(data, W);
        state.video[who].push([
          now,
          value === null || value === undefined ? null : age(value, now),
        ]);
      });
    } else if (track.kind === Track.Kind.Audio) {
      // Chrome only feeds a remote track to Web Audio while a media element plays it.
      const el = track.attach();
      el.muted = true;
      document.body.appendChild(el);
      state.audio[who] = [];
      onTones(listen, new MediaStream([track.mediaStreamTrack]), (ms) => state.audio[who].push(ms));
    }
  }
  setInterval(async () => {
    for (const p of room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) {
        const report = await pub.track?.getRTCStatsReport?.();
        report?.forEach((s) => {
          if (s.type === "inbound-rtp") state.inbound[`${p.identity}:${s.kind}`] = s;
        });
      }
    }
  }, 2000);
}

async function compositor() {
  const [el, ctx] = canvas();
  document.body.style.cssText = "margin:0;background:#000;overflow:hidden";
  el.style.cssText = "width:100vw;height:100vh;display:block";
  const videos = new Map<string, HTMLVideoElement>();
  const draw = () => {
    ctx.fillStyle = "#111";
    ctx.fillRect(0, 0, W, H);
    const ids = [...videos.keys()].sort();
    const tileW = W / Math.max(2, ids.length);
    const tileH = (tileW * 9) / 16;
    ids.forEach((id, i) => {
      const v = videos.get(id);
      if (v?.videoWidth) ctx.drawImage(v, i * tileW, (H - tileH) / 2, tileW, tileH);
    });
    drawClock(ctx, 0, H - 40, W, 40, Date.now());
    requestAnimationFrame(draw);
  };
  draw();

  const mix = new AudioContext({ sampleRate: 48000 });
  const out = mix.createMediaStreamDestination();
  const subscribed = (track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) => {
    const el = track.attach();
    el.muted = true;
    el.style.display = "none";
    document.body.appendChild(el);
    if (track.kind === Track.Kind.Video) videos.set(participant.identity, el as HTMLVideoElement);
    else {
      const src = mix.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
      src.connect(out);
      // Egress records what the page plays.
      if (!q.get("whip")) src.connect(mix.destination);
    }
  };
  await join((room) => {
    room.on(RoomEvent.TrackSubscribed, subscribed);
    room.on(RoomEvent.TrackUnsubscribed, (_t, _p, participant) =>
      videos.delete(participant.identity),
    );
  });

  const whip = q.get("whip");
  if (!whip) return;
  const pc = new RTCPeerConnection();
  const v = pc.addTransceiver(el.captureStream(30).getVideoTracks()[0], {
    direction: "sendonly",
    sendEncodings: [{ maxBitrate: 4_000_000, maxFramerate: 30 }],
  });
  // One video codec in the offer: the importer can misread the video otherwise.
  const h264 = RTCRtpSender.getCapabilities("video")?.codecs.filter(
    (c) =>
      c.mimeType === "video/H264" &&
      c.sdpFmtpLine?.includes("packetization-mode=1") &&
      c.sdpFmtpLine.includes("42e01f"),
  );
  if (h264?.length) v.setCodecPreferences(h264.slice(0, 1));
  pc.addTransceiver(out.stream.getAudioTracks()[0], { direction: "sendonly" });
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") resolve();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && resolve();
    setTimeout(resolve, 2000);
  });
  const res = await fetch(whip, {
    method: "POST",
    headers: { "Content-Type": "application/sdp" },
    body: pc.localDescription?.sdp,
  });
  if (!res.ok) throw new Error(`WHIP ${res.status}: ${await res.text()}`);
  await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
  pc.onconnectionstatechange = () => {
    state.whip = pc.connectionState;
  };
  state.whip = pc.connectionState;
}

(role === "compositor" ? compositor() : guest()).catch((e) => state.errors.push(String(e)));

// The Stage mix (#66, from spike S7): headless Chromium runs this page for
// services/mixer. It joins the streamer's LiveKit room unseen, draws everyone on
// camera into one 1280x720 picture, mixes their sound, and while a guest is on
// camera sends the result over WHIP to the stream's mix listener. That listener
// publishes it as the stream's own broadcast, which takes over from the streamer's
// feed until the mix ends (services/ingest/README.md#the-stage-mix).
//
// The hash carries `url` (LiveKit's signalling) and `token` (a compositor token
// from controld), and `clock=1` to draw the wall clock along the bottom for the
// latency test. The WHIP requests go through two functions the mixer adds to the
// page, `mixOffer(sdp)` and `mixEnd()`, so the page needs neither the listener's
// address nor CORS headers it does not send.
import {
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  Room,
  RoomEvent,
  Track,
} from "livekit-client";
import { element } from "./dom.ts";
import { fit, layout } from "./mix-layout.ts";

declare global {
  interface Window {
    /** Posts the WHIP offer and returns the answer. */
    mixOffer?: (sdp: string) => Promise<string>;
    /** Ends the WHIP session, so the stream's own feed returns at once. */
    mixEnd?: () => Promise<void>;
    /** What the mixer and tests read. */
    mix: {
      joined: boolean;
      onAir: boolean;
      whip: string;
      tiles: number;
      errors: string[];
      /** The WHIP session could not start or broke off; the mixer starts the page again. */
      failed: boolean;
      /** While on air: what the mix sends, and what each camera brings in. */
      stats: string;
    };
  }
}

const WIDTH = 1280;
const HEIGHT = 720;
/** How long the room may have no guest on camera before the mix ends; covers a reconnect. */
const OFF_AIR_AFTER_MS = 2000;

const hash = new URLSearchParams(location.hash.slice(1));
const status = element<HTMLElement>("status");
const canvas = element<HTMLCanvasElement>("mix");
const media = element<HTMLElement>("media");
const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;

const state: Window["mix"] = {
  joined: false,
  onAir: false,
  whip: "",
  tiles: 0,
  errors: [],
  failed: false,
  stats: "",
};
window.mix = state;
const report = (error: unknown) => {
  state.errors.push(String(error));
  status.textContent = `error: ${error}`;
};
addEventListener("error", (e) => report(e.message));
addEventListener("unhandledrejection", (e) => report(e.reason));

interface OnCamera {
  participant: Participant;
  video: HTMLVideoElement;
  since: number;
}
const cameras = new Map<string, OnCamera>();

/** Streamer first, then everyone else in the order they came on camera. */
function ordered(): OnCamera[] {
  return [...cameras.values()].sort(
    (a, b) =>
      Number(b.participant.attributes.role === "streamer") -
        Number(a.participant.attributes.role === "streamer") || a.since - b.since,
  );
}

const guestOnCamera = () =>
  [...cameras.values()].some((c) => c.participant.attributes.role === "guest");

/** The clock burned.ts in the e2e tests reads: 32 blocks along the bottom 1/18. */
function drawClock(now: number) {
  const strip = HEIGHT / 18;
  const value = now % 2 ** 24;
  const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
  const word = (value | (check << 24)) >>> 0;
  for (let i = 0; i < 32; i++) {
    ctx.fillStyle = (word >>> i) & 1 ? "#fff" : "#000";
    ctx.fillRect((i * WIDTH) / 32, HEIGHT - strip, WIDTH / 32, strip);
  }
}

let drawing = false;
function draw() {
  if (!drawing) return;
  ctx.fillStyle = "#111";
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  const shown = ordered();
  state.tiles = shown.length;
  layout(shown.length, WIDTH, HEIGHT).forEach((tile, i) => {
    const { participant, video } = shown[i];
    if (video.videoWidth) {
      const at = fit(video.videoWidth, video.videoHeight, tile);
      ctx.drawImage(video, at.x, at.y, at.width, at.height);
    }
    // The name goes at the top, clear of anything a camera shows along its bottom.
    ctx.font = "600 20px system-ui, sans-serif";
    const name = participant.name || participant.identity;
    ctx.fillStyle = "rgb(0 0 0 / 0.6)";
    ctx.fillRect(tile.x + 8, tile.y + 8, ctx.measureText(name).width + 16, 30);
    ctx.fillStyle = "#fff";
    ctx.fillText(name, tile.x + 16, tile.y + 30);
  });
  if (hash.get("clock") === "1") drawClock(Date.now());
  requestAnimationFrame(draw);
}

// Every microphone in the room, mixed. Chromium feeds a remote track to Web Audio only
// while a media element plays it, so each also plays, muted, from an element.
const audio = new AudioContext({ sampleRate: 48000 });
const sound = audio.createMediaStreamDestination();
const sources = new Map<string, MediaStreamAudioSourceNode>();

function subscribed(track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) {
  const el = track.attach();
  el.muted = true;
  media.append(el);
  if (track.kind === Track.Kind.Video && track.source === Track.Source.Camera) {
    cameras.set(participant.identity, {
      participant,
      video: el as HTMLVideoElement,
      since: performance.now(),
    });
  } else if (track.kind === Track.Kind.Audio && track.sid) {
    const source = audio.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
    source.connect(sound);
    sources.set(track.sid, source);
  }
  update();
}

function unsubscribed(track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) {
  for (const el of track.detach()) el.remove();
  if (track.kind === Track.Kind.Video && track.source === Track.Source.Camera) {
    cameras.delete(participant.identity);
  } else if (track.sid) {
    sources.get(track.sid)?.disconnect();
    sources.delete(track.sid);
  }
  update();
}

let pc: RTCPeerConnection | undefined;
let offAirTimer: ReturnType<typeof setTimeout> | undefined;
/** Serialises going on and off air, so a quick change waits for the one before. */
let switching: Promise<void> = Promise.resolve();

function update() {
  if (guestOnCamera()) {
    clearTimeout(offAirTimer);
    offAirTimer = undefined;
    if (!state.onAir) {
      state.onAir = true;
      switching = switching.then(onAir).catch((error) => {
        report(error);
        state.failed = true;
      });
    }
  } else if (state.onAir && offAirTimer === undefined) {
    offAirTimer = setTimeout(() => {
      offAirTimer = undefined;
      if (guestOnCamera()) return;
      state.onAir = false;
      switching = switching.then(offAir).catch(report);
    }, OFF_AIR_AFTER_MS);
  }
}

async function onAir() {
  if (!window.mixOffer) throw new Error("no mixOffer: run this page from services/mixer");
  drawing = true;
  draw();
  await audio.resume();
  const connection = new RTCPeerConnection();
  pc = connection;
  const video = connection.addTransceiver(canvas.captureStream(30).getVideoTracks()[0], {
    direction: "sendonly",
    sendEncodings: [{ maxBitrate: 4_000_000, maxFramerate: 30 }],
  });
  // One video codec in the offer, or the importer can misread the video
  // (services/ingest/README.md). Constrained Baseline, as the spike sent.
  const h264 = RTCRtpSender.getCapabilities("video")?.codecs.filter(
    (c) =>
      c.mimeType === "video/H264" &&
      c.sdpFmtpLine?.includes("packetization-mode=1") &&
      c.sdpFmtpLine.includes("42e01f"),
  );
  if (h264?.length) video.setCodecPreferences(h264.slice(0, 1));
  // Under load Chrome would rather drop frames than shrink the picture viewers see.
  const parameters = video.sender.getParameters() as RTCRtpSendParameters & {
    degradationPreference?: string;
  };
  parameters.degradationPreference = "maintain-resolution";
  await video.sender.setParameters(parameters);
  connection.addTransceiver(sound.stream.getAudioTracks()[0], { direction: "sendonly" });
  connection.onconnectionstatechange = () => {
    state.whip = connection.connectionState;
    if (connection.connectionState === "failed") state.failed = true;
  };
  await connection.setLocalDescription(await connection.createOffer());
  // The listener does not take trickled candidates, so the offer carries them all.
  await new Promise<void>((resolve) => {
    if (connection.iceGatheringState === "complete") resolve();
    connection.onicegatheringstatechange = () =>
      connection.iceGatheringState === "complete" && resolve();
    setTimeout(resolve, 2000);
  });
  const answer = await window.mixOffer(connection.localDescription?.sdp ?? "");
  await connection.setRemoteDescription({ type: "answer", sdp: answer });
  state.whip = connection.connectionState;
  status.textContent = "on air";
}

/** One line on the mix's video and each camera's, so the mixer can log resolution drops. */
async function readStats(): Promise<string> {
  const parts: string[] = [];
  const describe = (s: RTCStats & Record<string, number | string>) =>
    `${s.frameWidth ?? "?"}x${s.frameHeight ?? "?"} ${Math.round(Number(s.framesPerSecond ?? 0))} fps`;
  for (const report of (await pc?.getStats())?.values() ?? []) {
    if (report.type === "outbound-rtp" && report.kind === "video") {
      parts.push(`sending ${describe(report)}, limited by ${report.qualityLimitationReason}`);
    }
  }
  for (const { participant, video } of cameras.values()) {
    const track = [...participant.trackPublications.values()].find((p) =>
      p.track?.attachedElements.includes(video),
    )?.track;
    for (const report of (await track?.getRTCStatsReport())?.values() ?? []) {
      if (report.type === "inbound-rtp") {
        parts.push(`${participant.name || participant.identity} ${describe(report)}`);
      }
    }
  }
  return parts.join("; ");
}

setInterval(() => {
  if (state.onAir) readStats().then((stats) => (state.stats = stats), report);
  else state.stats = "";
}, 2000);

async function offAir() {
  drawing = false;
  try {
    await window.mixEnd?.();
  } finally {
    pc?.close();
    pc = undefined;
    state.whip = "";
    status.textContent = "off air";
  }
}

async function start() {
  const room = new Room({ adaptiveStream: false, dynacast: false });
  // Handlers go on before connecting, or tracks already in the room are missed.
  room
    .on(RoomEvent.TrackSubscribed, subscribed)
    .on(RoomEvent.TrackUnsubscribed, unsubscribed)
    .on(RoomEvent.ParticipantAttributesChanged, update)
    .on(RoomEvent.Disconnected, () => {
      cameras.clear();
      update();
      status.textContent = "disconnected";
      state.joined = false;
    });
  await room.connect(hash.get("url") ?? "", hash.get("token") ?? "", { autoSubscribe: true });
  state.joined = true;
  status.textContent = `in ${room.name}, off air`;
}

start().catch(report);

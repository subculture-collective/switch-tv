// The Stage engine, for the front row: it joins the stream's LiveKit room with a seat's
// token, as a hidden participant that only watches, and shows everyone who publishes there
// side by side. This is the only player file that knows livekit-client, which it loads only
// when a viewer takes a seat. See README.md.
import type { RemoteTrack, Room } from "livekit-client";
import type { EngineFactory } from "./player.ts";

const LATENCY_INTERVAL_MS = 500;
/** The Stage tier's target delay (section 2 of docs/architecture-plan.md). */
const TARGET_MS = 300;

export const stageEngine: EngineFactory = (container, options, emit) => {
  const seat = options.seat;
  const grid = document.createElement("div");
  grid.style.cssText =
    "display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 4px; background: #000";
  container.append(grid);

  let room: Room | undefined;
  let closed = false;
  let paused = false;
  let muted = options.muted;
  let volume = options.volume;
  let started = false;
  /** The video and audio elements of each participant's tracks, by track SID. */
  const media = new Map<string, HTMLMediaElement>();
  /** Jitter-buffer totals at the last reading, for the delay since. */
  let last = { delay: 0, count: 0 };

  const fail = (message: string) => {
    if (!closed) emit("error", { code: "connection", message, fatal: true });
  };

  const setAudio = () => {
    for (const el of media.values()) {
      if (el instanceof HTMLAudioElement) {
        el.muted = muted || paused;
        el.volume = volume;
      }
    }
  };

  const show = (track: RemoteTrack) => {
    const el = track.attach();
    const sid = track.sid ?? String(media.size);
    media.set(sid, el);
    if (el instanceof HTMLVideoElement) {
      el.muted = true;
      el.playsInline = true;
      el.style.cssText = "display: block; width: 100%; height: auto; aspect-ratio: 16 / 9";
      el.addEventListener("playing", () => {
        if (!started) {
          started = true;
          emit("rung", { id: "stage", width: el.videoWidth, height: el.videoHeight });
        }
        options.playback("playing");
      });
      el.addEventListener("waiting", () => options.playback("stalled"));
      grid.append(el);
    } else {
      el.hidden = true;
      container.append(el);
      setAudio();
    }
    if (paused) el.pause();
  };

  const drop = (track: RemoteTrack) => {
    for (const el of track.detach()) el.remove();
    if (track.sid) media.delete(track.sid);
  };

  /**
   * The delay of the first video: half the round trip to LiveKit plus the time frames wait in
   * the jitter buffer. It leaves out capture and encoding at the sender, which the MoQ
   * reading includes.
   */
  const readLatency = async () => {
    const track = room
      ? [...room.remoteParticipants.values()]
          .flatMap((p) => [...p.videoTrackPublications.values()])
          .find((pub) => pub.track)?.track
      : undefined;
    const report = await track?.getRTCStatsReport();
    if (!report || closed || paused) return;
    let rtt: number | undefined;
    let delay: number | undefined;
    for (const stat of report.values()) {
      if (stat.type === "candidate-pair" && stat.nominated && stat.currentRoundTripTime) {
        rtt = stat.currentRoundTripTime;
      }
      if (stat.type === "inbound-rtp" && stat.kind === "video" && stat.jitterBufferEmittedCount) {
        const count = stat.jitterBufferEmittedCount - last.count;
        if (count > 0) delay = (stat.jitterBufferDelay - last.delay) / count;
        last = { delay: stat.jitterBufferDelay, count: stat.jitterBufferEmittedCount };
      }
    }
    if (rtt === undefined || delay === undefined) return;
    emit("latency", { ms: Math.round((rtt / 2 + delay) * 1000), targetMs: TARGET_MS });
  };
  const latencyTimer = setInterval(() => void readLatency().catch(() => {}), LATENCY_INTERVAL_MS);

  const start = async () => {
    if (!seat) return fail("no front-row seat");
    let livekit: typeof import("livekit-client");
    try {
      livekit = await import("livekit-client");
    } catch (error) {
      return fail(`no Stage: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (closed) return;
    const { Room, RoomEvent } = livekit;
    room = new Room({ adaptiveStream: true });
    room
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => show(track))
      .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => drop(track))
      .on(RoomEvent.Disconnected, () => fail("left the Stage room"));
    try {
      await room.connect(seat.url, seat.token);
    } catch (error) {
      fail(`cannot join the Stage room: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  void start();

  return {
    tier: "stage",
    setPaused(next) {
      paused = next;
      for (const el of media.values()) {
        if (paused) el.pause();
        else el.play().catch(() => {});
      }
      setAudio();
    },
    setAudio(nextMuted, nextVolume) {
      muted = nextMuted;
      volume = nextVolume;
      setAudio();
    },
    setRung() {},
    setPlaybackRate() {},
    // LiveKit carries no capture time, so chat shows messages as they arrive here.
    wallClock: () => undefined,
    close() {
      closed = true;
      clearInterval(latencyTimer);
      void room?.disconnect();
      for (const el of media.values()) el.remove();
      grid.remove();
    },
  };
};

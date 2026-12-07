// The LL-HLS engine, for the fallback tier. This is the only file that knows hls.js, which
// it loads only when a viewer needs it. See README.md.
import type Hls from "hls.js";
import { HLS_HOLD, holdRate } from "./latency.ts";
import type { EngineFactory } from "./player.ts";

const LATENCY_INTERVAL_MS = 500;
// Playback is sped up only with this much media buffered ahead, so catching up does not
// run the buffer dry.
const MIN_AHEAD_TO_SPEED_UP_S = 1;

export const hlsEngine: EngineFactory = (container, options, emit) => {
  const video = document.createElement("video");
  video.muted = options.muted;
  video.volume = options.volume;
  video.playsInline = true;
  video.style.cssText = "display: block; width: 100%; height: auto";
  container.append(video);

  let hls: Hls | undefined;
  let closed = false;
  let paused = false;

  video.addEventListener("playing", () => options.playback("playing"));
  video.addEventListener("waiting", () => options.playback("stalled"));

  const play = () => {
    video.play().catch((error: unknown) => {
      // Browsers refuse sound before the viewer has interacted with the page, and then
      // refuse to play at all. Play without it; the next setAudio after a click brings it.
      if (closed || paused || video.muted || (error as Error).name !== "NotAllowedError") return;
      video.muted = true;
      play();
    });
  };

  const start = async () => {
    let url: string;
    let Hls: typeof import("hls.js").default;
    try {
      url = await options.hls();
      Hls = (await import("hls.js")).default;
    } catch (error) {
      const message = `no LL-HLS: ${error instanceof Error ? error.message : String(error)}`;
      if (!closed) emit("error", { code: "connection", message, fatal: true });
      return;
    }
    if (closed) return;
    if (!Hls.isSupported()) {
      // Safari plays HLS itself.
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = url;
        if (!paused) play();
      } else {
        emit("error", {
          code: "unsupported",
          message: "this browser cannot play HLS",
          fatal: true,
        });
      }
      return;
    }
    // The player holds the target itself (see the latency timer), so hls.js's own rate
    // control, which only speeds up, stays off. hls.js starts and resumes at the target, and
    // does not raise it after a stall.
    hls = new Hls({
      lowLatencyMode: true,
      liveSyncDuration: HLS_HOLD.targetMs / 1000,
      liveSyncOnStallIncrease: 0,
      maxLiveSyncPlaybackRate: 1,
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, (_, { level }) => {
      const rung = hls?.levels[level];
      if (!rung) return;
      emit("rung", {
        id: rung.name || String(level),
        width: rung.width || undefined,
        height: rung.height || undefined,
        bitrate: rung.bitrate || undefined,
      });
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      emit(
        "rungs",
        hls?.levels.map((level, index) => ({
          id: level.name || String(index),
          width: level.width || undefined,
          height: level.height || undefined,
          bitrate: level.bitrate || undefined,
        })) ?? [],
      );
    });
    hls.on(Hls.Events.ERROR, (_, data) => {
      emit("error", { code: "connection", message: `LL-HLS: ${data.details}`, fatal: data.fatal });
    });
    hls.loadSource(url);
    hls.attachMedia(video);
    if (!paused) play();
  };
  void start();

  // hls.js measures how far playback trails the newest media the playlist lists. The rate
  // moves that toward the target, by at most 5%.
  const latencyTimer = setInterval(() => {
    if (!hls || video.paused || hls.latency <= 0) return;
    const ms = hls.latency * 1000;
    emit("latency", { ms: Math.round(ms), targetMs: HLS_HOLD.targetMs });
    let rate = holdRate(ms, HLS_HOLD);
    if (rate > 1 && bufferedAhead(video) < MIN_AHEAD_TO_SPEED_UP_S) rate = 1;
    if (video.playbackRate !== rate) video.playbackRate = rate;
  }, LATENCY_INTERVAL_MS);

  return {
    tier: "fallback",
    setPaused: (value) => {
      paused = value;
      if (value) {
        video.pause();
        return;
      }
      // Resume at the live edge, not where the picture stopped.
      const edge = hls?.liveSyncPosition;
      if (edge) video.currentTime = edge;
      play();
    },
    setAudio: (muted, volume) => {
      // Unmuting before the viewer has interacted with the page would stop the video.
      video.muted = muted || navigator.userActivation?.hasBeenActive === false;
      video.volume = volume;
    },
    setRung: (rung) => {
      if (!hls) return;
      if (!rung) {
        hls.currentLevel = -1;
        return;
      }
      const level = hls.levels.findIndex(
        (level) => (level.name || String(hls?.levels.indexOf(level))) === rung.id,
      );
      if (level >= 0) hls.currentLevel = level;
    },
    setPlaybackRate: (rate) => {
      video.playbackRate = rate;
    },
    // The playlist dates each segment with its capture time (services/packager).
    wallClock: () => hls?.playingDate?.getTime(),
    close: () => {
      closed = true;
      clearInterval(latencyTimer);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
      video.remove();
    },
  };
};

/** Seconds of media buffered past the playback position. */
function bufferedAhead(video: HTMLVideoElement): number {
  const { buffered, currentTime } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i)) {
      return buffered.end(i) - currentTime;
    }
  }
  return 0;
}

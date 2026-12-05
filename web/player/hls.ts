// The LL-HLS engine, for the fallback tier. This is the only file that knows hls.js, which
// it loads only when a viewer needs it. See README.md.
import type Hls from "hls.js";
import type { EngineFactory } from "./player.ts";

const LATENCY_INTERVAL_MS = 500;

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
    hls = new Hls({ lowLatencyMode: true });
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
    hls.on(Hls.Events.ERROR, (_, data) => {
      emit("error", { code: "connection", message: `LL-HLS: ${data.details}`, fatal: data.fatal });
    });
    hls.loadSource(url);
    hls.attachMedia(video);
    if (!paused) play();
  };
  void start();

  // hls.js measures how far playback trails the newest media the playlist lists.
  const latencyTimer = setInterval(() => {
    if (!hls || video.paused || hls.latency <= 0) return;
    emit("latency", {
      ms: Math.round(hls.latency * 1000),
      targetMs: Math.round((hls.targetLatency ?? 0) * 1000),
    });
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

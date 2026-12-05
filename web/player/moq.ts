// The MoQ engine. This is the only file that knows @moq/watch, so a version bump
// of the wrapped player is made here. See README.md for what the engine does.
import * as Watch from "@moq/watch";
import { frameWallClock } from "./clock.ts";
import type { EngineFactory, Rung } from "./player.ts";
import { overdueDownswitch, shownRung } from "./rungs.ts";

const RUNG_INTERVAL_MS = 100;
const LATENCY_INTERVAL_MS = 500;
const DOWNSWITCH_PATIENCE_MS = 2000;
const VISIBLE_MARGIN = "20%";

export const moqEngine: EngineFactory = (container, options, emit) => {
  const { Effect, Signal } = Watch.Signals;

  const canvas = document.createElement("canvas");
  // 16:9 until the first picture sizes it. The engine caps the rung by the size
  // shown, and a canvas's default 2:1 would rule out a rung that fits.
  canvas.width = 16;
  canvas.height = 9;
  canvas.style.cssText = "display: block; width: 100%; height: auto";
  container.append(canvas);

  const connection = new Watch.Net.Connection({ url: new URL(options.relayUrl), enabled: true });
  const paused = new Signal(false);
  const muted = new Signal(options.muted);
  const volume = new Signal(options.volume);
  const visible = new Signal<Watch.Video.Visible>(VISIBLE_MARGIN);
  const target = new Signal<Watch.Video.Target | undefined>(undefined);
  const player = new Watch.Player({
    origin: connection.origin,
    probe: connection.probe,
    name: Watch.Net.Path.from(options.broadcast),
    canvas,
    paused,
    muted,
    volume,
    visible,
    target,
  });

  // No rung bigger than the picture is shown, as the engine's own element does.
  const resize = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    if (width <= 0 || height <= 0) return;
    const scale = window.devicePixelRatio || 1;
    target.set({ width: Math.round(width * scale), height: Math.round(height * scale) });
  });
  resize.observe(canvas);

  const signals = new Effect();

  signals.run((effect) => {
    if (effect.get(player.video.source.out.error) !== "unsupported") return;
    emit("error", {
      code: "unsupported",
      message: "this browser can decode none of the video renditions",
      fatal: true,
    });
  });

  // A relay that cannot be reached is retried forever; only a refusal stops it.
  let status = "disconnected";
  signals.run((effect) => {
    const next = effect.get(connection.status);
    if (next === "disconnected" && status !== next) {
      emit("error", { code: "connection", message: "no session with the relay", fatal: false });
    }
    status = next;
  });
  signals.run((effect) => {
    const error = effect.get(connection.error);
    if (error) emit("error", { code: "connection", message: error.message, fatal: true });
  });

  // The engine picks a rendition and keeps the old one on screen until the new
  // one catches up. Over a link too slow for the old one it never does, because
  // the old one goes on taking the whole link: drop it, so the new one gets through.
  const overdue = overdueDownswitch(DOWNSWITCH_PATIENCE_MS);
  let reported = "";
  let restart: ReturnType<typeof setTimeout> | undefined;
  const rungTimer = setInterval(() => {
    const id = player.video.source.out.track.peek();
    const config = player.video.source.out.config.peek();
    if (id === undefined || !config) return;
    const selected = toRung(id, config);
    const frame = player.renderer.out.frame.peek();
    const shown = frame
      ? shownRung(
          selected,
          Object.entries(player.video.source.out.available.peek()).map(([id, c]) => toRung(id, c)),
          { width: frame.displayWidth, height: frame.displayHeight },
        )
      : selected;
    // The catalog is republished for other changes too.
    if (JSON.stringify(shown) !== reported) {
      reported = JSON.stringify(shown);
      emit("rung", shown);
    }
    // A picture held on purpose, by pause or off screen, is not overdue.
    const playing = !paused.peek() && player.renderer.out.visible.peek();
    if (!overdue(shown, playing ? selected : shown, performance.now())) return;
    // Downloading stops while the video counts as out of sight; the picture stays.
    visible.set("never");
    restart = setTimeout(() => visible.set(VISIBLE_MARGIN));
  }, RUNG_INTERVAL_MS);

  // The engine's clock maps a frame's timestamp to the earliest moment such a
  // frame has arrived. The age of the frame on screen against that is how far the
  // picture trails the live edge.
  const latencyTimer = setInterval(() => {
    if (paused.peek() || !player.renderer.out.visible.peek()) return;
    const reference = player.sync.out.reference.peek();
    const shown = player.renderer.out.timestamp.peek();
    if (reference === undefined || shown === undefined) return;
    emit("latency", {
      ms: Math.round(Watch.Net.Time.Milli.now() - reference - shown),
      targetMs: Math.round(player.sync.out.delay.peek()),
    });
  }, LATENCY_INTERVAL_MS);

  return {
    tier: "live",
    setPaused: (value) => paused.set(value),
    setAudio: (nextMuted, nextVolume) => {
      muted.set(nextMuted);
      volume.set(nextVolume);
    },
    wallClock: () =>
      frameWallClock(player.broadcast.out.catalog.peek(), player.renderer.out.timestamp.peek()),
    close: () => {
      clearInterval(rungTimer);
      clearInterval(latencyTimer);
      clearTimeout(restart);
      resize.disconnect();
      signals.close();
      player.close();
      connection.close();
      canvas.remove();
    },
  };
};

function toRung(
  id: string,
  config: { codedWidth?: number; codedHeight?: number; bitrate?: number },
) {
  return {
    id,
    width: config.codedWidth,
    height: config.codedHeight,
    bitrate: config.bitrate,
  } satisfies Rung;
}

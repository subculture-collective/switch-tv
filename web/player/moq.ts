// The MoQ engine. This is the only file that knows @moq/watch, so a version bump
// of the wrapped player is made here. See README.md for what the engine does.
import * as Watch from "@moq/watch";
import { type Clock, catalogClock, frameWallClock, newTimeline } from "./clock.ts";
import type { EngineFactory, RelayGrant, Rung } from "./player.ts";
import { renewDelay, retryDelay } from "./renew.ts";
import { overdueDownswitch, shownRung } from "./rungs.ts";

const RUNG_INTERVAL_MS = 100;
const LATENCY_INTERVAL_MS = 500;
const DOWNSWITCH_PATIENCE_MS = 2000;
const VISIBLE_MARGIN = "20%";
// A picture that should be moving and has not for this long has stalled.
const STALL_MS = 500;
// How long a renewed connection may take to see the broadcast before the player switches anyway.
const HANDOVER_TIMEOUT_MS = 5000;

// @moq/watch 0.6.6 marks only the first audio frame of each group as a key chunk. After it
// configures the decoder on any other frame, Chrome refuses that chunk with a DataError, the
// audio task ends, and the sound never starts (#144). Every AAC and Opus frame decodes on its
// own, so each audio chunk is a key chunk.
class KeyAudioChunk extends EncodedAudioChunk {
  constructor(init: EncodedAudioChunkInit) {
    super({ ...init, type: "key" });
  }
}
if (typeof EncodedAudioChunk !== "undefined") globalThis.EncodedAudioChunk = KeyAudioChunk;

export const moqEngine: EngineFactory = (container, options, emit) => {
  const { Effect, Signal } = Watch.Signals;

  const canvas = document.createElement("canvas");
  // 16:9 until the first picture sizes it. The engine caps the rung by the size
  // shown, and a canvas's default 2:1 would rule out a rung that fits.
  canvas.width = 16;
  canvas.height = 9;
  canvas.style.cssText = "display: block; width: 100%; height: auto";
  container.append(canvas);

  const signals = new Effect();
  // The connection the player reads from. A renewed token gets a new connection, which takes
  // over once it can see the broadcast; see README.md.
  const active = new Signal<Watch.Net.Connection | undefined>(undefined);
  const origin = signals.computed((effect) => {
    const connection = effect.get(active);
    return connection && effect.get(connection.origin);
  });
  const probe = signals.computed((effect) => {
    const connection = effect.get(active);
    return connection && effect.get(connection.probe);
  });
  const paused = new Signal(false);
  const muted = new Signal(options.muted);
  const volume = new Signal(options.volume);
  const visible = new Signal<Watch.Video.Visible>(VISIBLE_MARGIN);
  const target = new Signal<Watch.Video.Target | undefined>(undefined);
  // The engine's own "auto" delay, sized from the round trip. A fixed one longer than about
  // 100 ms left the audio buffer stalled, and each audio skip let the waiting frames out at
  // once, so the picture fell to a few frames a second whenever the sound was on (#143).
  const player = new Watch.Player({
    origin,
    probe,
    name: Watch.Net.Path.from(options.broadcast),
    canvas,
    paused,
    muted,
    volume,
    visible,
    target,
  });

  // The relay serves the newest publisher of the name, so the Stage mix takes the broadcast over
  // and gives it back, each publisher counting its timestamps from its own zero. The engine's
  // reference, the earliest arrival seen per timestamp, only moves earlier, and the new
  // subscription does not reset it. On a later timeline (the mix) it would keep the old one:
  // frames would play as soon as they decode and the latency read seconds high (#136). A new
  // clock in the catalog marks the change, so the reference starts again there.
  //
  // That is the only reset kept. The engine's audio resets the reference each time it skips a
  // group, about 8 times a second, and each reset lets every waiting frame out at once: the
  // picture drops to about 23 frames a second while the sound is on (#144).
  const reset = player.sync.reset.bind(player.sync);
  player.sync.reset = () => {};
  let timeline: Clock | undefined;
  signals.run((effect) => {
    const clock = catalogClock(effect.get(player.broadcast.out.catalog));
    if (!clock) return;
    if (newTimeline(timeline, clock)) reset();
    timeline = clock;
  });

  // No rung bigger than the picture is shown, as the engine's own element does.
  const resize = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    if (width <= 0 || height <= 0) return;
    const scale = window.devicePixelRatio || 1;
    target.set({ width: Math.round(width * scale), height: Math.round(height * scale) });
  });
  resize.observe(canvas);

  signals.run((effect) => {
    if (effect.get(player.video.source.out.error) !== "unsupported") return;
    emit("error", {
      code: "unsupported",
      message: "this browser can decode none of the video renditions",
      fatal: true,
    });
  });

  // Fetches a token, connects with it and, once the new connection sees the broadcast, makes
  // it the active one. The relay closes a session when its token expires, so this runs again
  // before then.
  let closed = false;
  let failures = 0;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  let grant: RelayGrant | undefined;
  const renewLater = (ms: number) => {
    clearTimeout(renewTimer);
    renewTimer = setTimeout(() => void renew(), ms);
  };
  let renewing = false;
  // A new connection loads the broadcast again. For a moment it has no catalog and, while
  // playing, no frame, so the canvas goes black. The clock stays on the last frame meanwhile,
  // so chat held for the picture is not let go all at once.
  let handoverUntil = 0;
  let lastClock: number | undefined;
  const renew = async () => {
    clearTimeout(renewTimer);
    // One renewal at a time; the one running schedules the next.
    if (renewing) return;
    renewing = true;
    try {
      await switchRelay();
    } finally {
      renewing = false;
    }
  };
  const switchRelay = async () => {
    let next: RelayGrant;
    try {
      next = await options.relay();
    } catch (error) {
      if (closed) return;
      failures++;
      const message = `no relay token: ${error instanceof Error ? error.message : String(error)}`;
      emit("error", { code: "connection", message, fatal: false });
      renewLater(retryDelay(failures));
      return;
    }
    if (closed) return;
    const connection = new Watch.Net.Connection({ url: new URL(next.url), enabled: true });
    const previous = active.peek();
    if (previous) await sees(connection, options.broadcast, HANDOVER_TIMEOUT_MS);
    if (closed) {
      connection.close();
      return;
    }
    grant = next;
    if (previous) handoverUntil = performance.now() + HANDOVER_TIMEOUT_MS;
    active.set(connection);
    previous?.close();
    const renewIn = renewDelay(next.ttlMs);
    if (renewIn !== undefined) renewLater(renewIn);
  };
  void renew();

  // A relay that cannot be reached is retried forever; only a refusal stops it.
  let status = "disconnected";
  signals.run((effect) => {
    const connection = effect.get(active);
    if (!connection) return;
    const next = effect.get(connection.status);
    if (next === "connected") failures = 0;
    if (next === "disconnected" && status !== next) {
      emit("error", { code: "connection", message: "no session with the relay", fatal: false });
    }
    status = next;
  });
  signals.run((effect) => {
    const connection = effect.get(active);
    const error = connection && effect.get(connection.error);
    if (!error) return;
    // A refused token, such as one that expired before it could be renewed, is
    // recoverable while the page can fetch a new one.
    const renewable = grant?.ttlMs !== undefined;
    emit("error", { code: "connection", message: error.message, fatal: !renewable });
    if (renewable) {
      failures++;
      renewLater(retryDelay(failures));
    }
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

  // Tells the player when the picture starts moving and when it stalls. A picture held on
  // purpose, by pause or off screen, has not stalled.
  let lastShown: number | undefined;
  let movedAt = 0;
  let moving = false;
  const playbackTimer = setInterval(() => {
    const now = performance.now();
    const shown = player.renderer.out.timestamp.peek();
    if (shown !== undefined && shown !== lastShown) {
      lastShown = shown;
      movedAt = now;
      if (!moving) options.playback("playing");
      moving = true;
    } else if (paused.peek() || !player.renderer.out.visible.peek()) {
      movedAt = now;
    } else if (moving && now - movedAt > STALL_MS) {
      moving = false;
      options.playback("stalled");
    }
  }, RUNG_INTERVAL_MS);

  // The engine's clock maps a frame's timestamp to the earliest moment such a frame has
  // arrived. The age of the frame on screen against that is how far the picture trails the
  // live edge; the engine aims for its delay.
  const latencyTimer = setInterval(() => {
    if (paused.peek() || !player.renderer.out.visible.peek()) return;
    const reference = player.sync.out.reference.peek();
    const shown = player.renderer.out.timestamp.peek();
    if (reference === undefined || shown === undefined) return;
    const ms = Watch.Net.Time.Milli.now() - reference - shown;
    emit("latency", { ms: Math.round(ms), targetMs: Math.round(player.sync.out.delay.peek()) });
  }, LATENCY_INTERVAL_MS);

  return {
    tier: "live",
    setPaused: (value) => paused.set(value),
    setAudio: (nextMuted, nextVolume) => {
      muted.set(nextMuted);
      volume.set(nextVolume);
    },
    wallClock: () => {
      const ms = frameWallClock(
        player.broadcast.out.catalog.peek(),
        player.renderer.out.timestamp.peek(),
      );
      if (ms !== undefined) lastClock = ms;
      else if (performance.now() < handoverUntil) return lastClock;
      return ms;
    },
    close: () => {
      closed = true;
      clearTimeout(renewTimer);
      clearInterval(rungTimer);
      clearInterval(latencyTimer);
      clearInterval(playbackTimer);
      clearTimeout(restart);
      resize.disconnect();
      signals.close();
      player.close();
      active.peek()?.close();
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

/** Resolves once `connection` sees `broadcast` announced, or after `timeoutMs`. */
async function sees(connection: Watch.Net.Connection, broadcast: string, timeoutMs: number) {
  const announced = connection.announced(Watch.Net.Path.Pattern.literal(broadcast));
  const timeout = new Promise<undefined>((resolve) => setTimeout(resolve, timeoutMs));
  try {
    for (;;) {
      const update = await Promise.race([announced.next(), timeout]);
      if (!update) return;
      if (update.kind !== "retracted") return;
    }
  } finally {
    announced.close();
  }
}

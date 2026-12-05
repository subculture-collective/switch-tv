// Sends a player's quality-of-experience events to the control plane's collector in batches.
// See README.md for the format.
import type { Player, PlayerEvents, Tier } from "./player.ts";

export interface QoEOptions {
  /** The collector, `/api/qoe` on the control plane. */
  url: string;
  broadcast: string;
  /** How often to send what has gathered. Default 10 s. */
  flushMs?: number;
  /** How often to record the latency reading. Default 5 s. */
  latencyMs?: number;
}

/** One QoE event, as the collector takes it. `t` is Unix milliseconds. */
export type QoEEvent = { t: number } & (
  | { type: "startup"; ms: number; tier: Tier }
  | { type: "rebuffer"; ms: number; tier: Tier }
  | { type: "latency"; ms: number; target_ms: number; tier: Tier }
  | { type: "tier"; tier: Tier; reason: PlayerEvents["tier"]["reason"] }
  | { type: "rung"; tier: Tier; rung: string; width?: number; height?: number; bitrate?: number }
  | { type: "error"; tier: Tier; code: string; message: string; fatal: boolean }
);

/** Everything sent in one request. */
export interface QoEBatch {
  /** Made new for each player, so it identifies no one. */
  session: string;
  broadcast: string;
  events: QoEEvent[];
}

// Sent at once when this many have gathered, which the collector also caps.
const MAX_BATCH = 50;
// Kept while the collector cannot be reached; the oldest go first.
const MAX_QUEUED = 200;
const MAX_MESSAGE = 200;
// A reading older than this is from before a pause or a switch, not the picture now.
const FRESH_MS = 2_000;

/** The parts of a player QoE reads. */
export type QoESource = Pick<Player, "on" | "tier" | "paused">;

/**
 * Reports `player`'s startup time, rebuffers, latency, tiers, rungs and errors to the
 * collector until the returned function is called, which sends what is left.
 */
export function reportQoE(player: QoESource, options: QoEOptions): () => void {
  const session = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  let queue: QoEEvent[] = [];
  let latest: { ms: number; targetMs: number; at: number } | undefined;

  const add = (event: QoEEvent) => {
    queue.push(event);
    if (queue.length > MAX_QUEUED) queue = queue.slice(-MAX_QUEUED);
    if (queue.length >= MAX_BATCH) flush(false);
  };

  // Sends what has gathered. A batch that fails is dropped: reporting must not disturb
  // watching, and the next batch carries on.
  const flush = (leaving: boolean) => {
    while (queue.length > 0) {
      const events = queue.slice(0, MAX_BATCH);
      queue = queue.slice(MAX_BATCH);
      const body = JSON.stringify({ session, broadcast: options.broadcast, events });
      // A page that is going away can still send a beacon.
      if (leaving && navigator.sendBeacon?.(options.url, blob(body))) continue;
      fetch(options.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: leaving,
      }).catch(() => {});
    }
  };

  const stops = [
    player.on("startup", ({ ms }) =>
      add({ t: Date.now(), type: "startup", ms, tier: player.tier }),
    ),
    player.on("rebuffer", ({ ms }) =>
      add({ t: Date.now(), type: "rebuffer", ms, tier: player.tier }),
    ),
    player.on("tier", ({ tier, reason }) => {
      latest = undefined;
      add({ t: Date.now(), type: "tier", tier, reason });
    }),
    player.on("rung", ({ id, width, height, bitrate }) =>
      add({ t: Date.now(), type: "rung", tier: player.tier, rung: id, width, height, bitrate }),
    ),
    player.on("error", ({ code, message, fatal }) =>
      add({
        t: Date.now(),
        type: "error",
        tier: player.tier,
        code,
        message: message.slice(0, MAX_MESSAGE),
        fatal,
      }),
    ),
    player.on("latency", ({ ms, targetMs }) => {
      latest = { ms, targetMs, at: Date.now() };
    }),
  ];

  const latencyTimer = setInterval(() => {
    const now = Date.now();
    if (!latest || player.paused || now - latest.at > FRESH_MS) return;
    add({ t: now, type: "latency", ms: latest.ms, target_ms: latest.targetMs, tier: player.tier });
  }, options.latencyMs ?? 5_000);
  const flushTimer = setInterval(() => flush(false), options.flushMs ?? 10_000);
  const onHide = () => {
    if (document.visibilityState === "hidden") flush(true);
  };
  const onPageHide = () => flush(true);
  globalThis.document?.addEventListener("visibilitychange", onHide);
  globalThis.addEventListener?.("pagehide", onPageHide);

  return () => {
    for (const stop of stops) stop();
    clearInterval(latencyTimer);
    clearInterval(flushTimer);
    globalThis.document?.removeEventListener("visibilitychange", onHide);
    globalThis.removeEventListener?.("pagehide", onPageHide);
    flush(true);
  };
}

function blob(body: string): Blob {
  return new Blob([body], { type: "application/json" });
}

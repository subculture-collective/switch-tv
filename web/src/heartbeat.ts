// Tells the control plane that this page is watching a broadcast, so the directory can count
// viewers. The control plane says how long to wait before the next heartbeat, 30 s by default.

const path = "/api/directory/heartbeat";
const defaultIntervalMs = 30_000;

export interface HeartbeatOptions {
  broadcast: string;
  /** Whether the viewer is watching now; a paused page is not counted. */
  watching: () => boolean;
}

/**
 * Sends a heartbeat now, and then as often as the control plane asks, until the returned
 * function stops it.
 */
export function startHeartbeat({ broadcast, watching }: HeartbeatOptions): () => void {
  // Made new for each page load, so it identifies no one. randomUUID would need HTTPS.
  const viewer = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  let intervalMs = defaultIntervalMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function beat(): Promise<void> {
    if (watching()) {
      try {
        const response = await fetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ viewer, broadcast }),
          signal: AbortSignal.timeout(10_000),
        });
        const reply = await response.json();
        if (reply.interval_ms >= 1000) intervalMs = reply.interval_ms;
      } catch {
        // Counting viewers must not disturb watching; the next heartbeat tries again.
      }
    }
    if (!stopped) timer = setTimeout(beat, intervalMs);
  }

  void beat();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

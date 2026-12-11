// What the chat overlay (overlay.html) reads from its address: the broadcast, the text size and
// the fade-out. No DOM, so it runs under `node --test`. See README.md#overlay-for-obs.

/** The text size in pixels, and its limits. */
export const DEFAULT_SIZE = 24;
export const MIN_SIZE = 12;
export const MAX_SIZE = 120;

/** The longest fade, in seconds; 0 is never. */
export const MAX_FADE = 3600;

export type OverlayOptions =
  | { broadcast: string; size: number; fade: number }
  /** What to show on the page instead of chat; the streamer sees the page only in OBS. */
  | { problem: string };

// The shape of a stream name that the chat gateway and service accept.
const STREAM = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/** A number from the query, or undefined if it is absent or not one. */
function number(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Reads `broadcast`, `size` and `fade` from a query string. A size or fade that is not a number
 * is the default; one out of range is moved to the nearest limit. A fade under a second is a
 * second, and a negative one is none.
 */
export function overlayOptions(query: string): OverlayOptions {
  const params = new URLSearchParams(query);
  const broadcast = params.get("broadcast")?.trim() ?? "";
  if (!broadcast) {
    return { problem: "Add ?broadcast=<name>.hang to this address, with the name of your stream." };
  }
  // The chat of a ladder such as `live.hang/transcode.hang` is the first stream's.
  const stream = broadcast.split("/")[0];
  if (stream.length > 100 || !STREAM.test(stream)) {
    return {
      problem: `“${broadcast.slice(0, 40)}” is not a stream name. Check ?broadcast= in this address.`,
    };
  }
  const size = number(params.get("size")) ?? DEFAULT_SIZE;
  const fade = number(params.get("fade")) ?? 0;
  return {
    broadcast,
    size: Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(size))),
    fade: fade <= 0 ? 0 : Math.min(MAX_FADE, Math.max(1, fade)),
  };
}

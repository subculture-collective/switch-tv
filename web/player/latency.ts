// How the LL-HLS engine holds its distance from the live edge: by playing up to 5% faster
// or slower, never by jumping. Kept apart from the engines so it can be tested without a
// browser. See README.md.

/** The most playback may be sped up or slowed down, as a share of real time. */
export const MAX_RATE_CHANGE = 0.05;

export interface Hold {
  /** The latency to hold, in milliseconds. */
  targetMs: number;
  /** Readings this close to the target need no correction. */
  deadbandMs: number;
  /** At this distance from the target and beyond, the rate changes by the full 5%. */
  rampMs: number;
}

/** LL-HLS: playback 2.5 s behind the newest media the playlist lists. */
export const HLS_HOLD: Hold = { targetMs: 2_500, deadbandMs: 100, rampMs: 500 };

/**
 * The playback rate that brings `latencyMs` back to the hold's target: above 1 behind it,
 * below 1 ahead of it, in proportion to the distance, and never more than 5% either way.
 * Rounded to hundredths, so small reading noise does not change the rate each time.
 */
export function holdRate(latencyMs: number, hold: Hold): number {
  const error = latencyMs - hold.targetMs;
  if (!Number.isFinite(error) || Math.abs(error) <= hold.deadbandMs) return 1;
  const share = Math.max(-1, Math.min(1, error / hold.rampMs));
  return 1 + Math.round(share * MAX_RATE_CHANGE * 100) / 100;
}

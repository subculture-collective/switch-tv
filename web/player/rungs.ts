// Rung bookkeeping that needs no engine.
import type { Rung } from "./player.ts";

/**
 * The rung a picture of this size belongs to. While a switch is under way the
 * picture is still the old rung's. Rungs of one size cannot be told apart, so the
 * selected one is assumed.
 */
export function shownRung(
  selected: Rung,
  rungs: Rung[],
  picture: { width: number; height: number },
): Rung {
  const fits = (rung: Rung) => rung.width === picture.width && rung.height === picture.height;
  return fits(selected) ? selected : (rungs.find(fits) ?? selected);
}

/**
 * Returns a check to call repeatedly with the rungs on screen and selected. It
 * answers true when a switch to a lower bitrate has waited `patienceMs` to reach
 * the screen, and then starts waiting afresh.
 */
export function overdueDownswitch(patienceMs: number) {
  let since: number | undefined;
  return (shown: Rung, selected: Rung, now: number): boolean => {
    const waiting = (selected.bitrate ?? Number.NaN) < (shown.bitrate ?? Number.NaN);
    if (!waiting) {
      since = undefined;
      return false;
    }
    since ??= now;
    if (now - since < patienceMs) return false;
    since = undefined;
    return true;
  };
}

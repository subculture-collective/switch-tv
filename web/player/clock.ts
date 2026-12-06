// The broadcast's wall clock, read from a hang catalog. No @moq/watch import, so
// it runs under `node --test`.

/** `wall` is the wall-clock time of PTS zero, in `timescale` units since the moq epoch. */
export interface Clock {
  wall: number;
  timescale: number;
}

/** The moq epoch, 2020-01-01T00:00:00Z, in Unix milliseconds. */
const MOQ_EPOCH = Date.UTC(2020, 0, 1);

/**
 * The catalog's wall-clock mapping: `sync.clock`, where moq-dev writes it from
 * moq-dev/moq#9633 on, or else the root `clock` of older publishers. `@moq/watch`
 * 0.6.6 parses only the root `clock`, but keeps unknown keys such as `sync`.
 */
export function catalogClock(catalog: unknown): Clock | undefined {
  const { sync, clock } = (catalog ?? {}) as { sync?: { clock?: unknown }; clock?: unknown };
  for (const candidate of [sync?.clock, clock]) {
    const { wall, timescale = 1_000_000 } = (candidate ?? {}) as Partial<Clock>;
    if (
      wall !== undefined &&
      Number.isSafeInteger(wall) &&
      wall >= 0 &&
      Number.isSafeInteger(timescale) &&
      timescale > 0
    ) {
      return { wall, timescale };
    }
  }
  return undefined;
}

/**
 * Whether `next` is another timeline than `previous`: a new publisher has taken the broadcast
 * over (the Stage mix, or the streamer's feed back after it), and its timestamps count from
 * another zero. A catalog without a clock tells nothing, and a renewal's reload carries the
 * same clock.
 */
export function newTimeline(previous: Clock | undefined, next: Clock | undefined): boolean {
  return (
    previous !== undefined &&
    next !== undefined &&
    (next.wall !== previous.wall || next.timescale !== previous.timescale)
  );
}

/**
 * How far a frame's wall-clock time may be from the viewer's clock. A live frame is
 * seconds old; WHIP from OBS 33 comes out decades off (services/ingest/README.md).
 */
const PLAUSIBLE_MS = 60 * 60 * 1000;

/**
 * The wall-clock time, in Unix milliseconds, of the frame with presentation time
 * `pts` (milliseconds). Undefined while the catalog has no clock, and when the
 * result is more than an hour from `now`, so a broken clock reads as none.
 */
export function frameWallClock(
  catalog: unknown,
  pts: number | undefined,
  now = Date.now(),
): number | undefined {
  const clock = catalogClock(catalog);
  if (!clock || pts === undefined) return undefined;
  const wall = MOQ_EPOCH + (clock.wall * 1000) / clock.timescale + pts;
  return Math.abs(wall - now) <= PLAUSIBLE_MS ? wall : undefined;
}

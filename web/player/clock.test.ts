import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogClock, frameWallClock, newTimeline } from "./clock.ts";

// 2026-12-04T00:00:00Z in microseconds since the moq epoch, 2020-01-01T00:00:00Z.
const wall = (Date.UTC(2026, 11, 4) - Date.UTC(2020, 0, 1)) * 1000;

test("reads sync.clock first, then the root clock", () => {
  assert.deepEqual(catalogClock({ sync: { clock: { wall, timescale: 1_000_000 } } }), {
    wall,
    timescale: 1_000_000,
  });
  assert.deepEqual(catalogClock({ clock: { wall: 5 } }), { wall: 5, timescale: 1_000_000 });
  assert.equal(catalogClock({ sync: { clock: { wall: 1 } }, clock: { wall: 2 } })?.wall, 1);
  assert.equal(catalogClock({ sync: { interval: 1000 }, clock: { wall: 2 } })?.wall, 2);
});

test("has no clock for a catalog without a valid one", () => {
  assert.equal(catalogClock(undefined), undefined);
  assert.equal(catalogClock({ video: {} }), undefined);
  assert.equal(catalogClock({ clock: { wall: -1 } }), undefined);
  assert.equal(catalogClock({ clock: { wall: 1, timescale: 0 } }), undefined);
});

test("adds the frame's presentation time in milliseconds to the clock", () => {
  const catalog = { sync: { clock: { wall, timescale: 1_000_000 } } };
  const now = Date.UTC(2026, 11, 4, 0, 0, 2);
  assert.equal(frameWallClock(catalog, 1500.25, now), Date.UTC(2026, 11, 4) + 1500.25);
  const seconds = { clock: { wall: 3, timescale: 1 } };
  assert.equal(frameWallClock(seconds, 0, Date.UTC(2020, 0, 1)), Date.UTC(2020, 0, 1, 0, 0, 3));
  assert.equal(frameWallClock(catalog, undefined, now), undefined);
  assert.equal(frameWallClock({}, 0, now), undefined);
});

test("reads a time more than an hour from the viewer's clock as no clock", () => {
  const catalog = { sync: { clock: { wall, timescale: 1_000_000 } } };
  const hour = 60 * 60 * 1000;
  assert.equal(frameWallClock(catalog, hour, Date.UTC(2026, 11, 4)), Date.UTC(2026, 11, 4) + hour);
  assert.equal(frameWallClock(catalog, hour + 1, Date.UTC(2026, 11, 4)), undefined);
  // WHIP from OBS 33: timestamps around 10^15 microseconds.
  assert.equal(frameWallClock(catalog, 1e12, Date.UTC(2026, 11, 4)), undefined);
});

test("a different clock is a new timeline; a missing or repeated one is not", () => {
  const feed = { wall: 1_000, timescale: 1_000_000 };
  const mix = { wall: 5_000, timescale: 1_000_000 };
  assert.equal(newTimeline(feed, mix), true);
  assert.equal(newTimeline(mix, feed), true);
  assert.equal(newTimeline(feed, { wall: 1_000, timescale: 1_000 }), true);
  assert.equal(newTimeline(feed, { ...feed }), false);
  assert.equal(newTimeline(undefined, feed), false);
  assert.equal(newTimeline(feed, undefined), false);
});

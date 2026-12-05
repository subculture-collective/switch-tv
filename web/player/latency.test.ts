import assert from "node:assert/strict";
import { test } from "node:test";
import { HLS_HOLD, holdRate, MOQ_HOLD, nextDelay } from "./latency.ts";

test("plays at normal speed near the target", () => {
  for (const ms of [275, 300, 325]) assert.equal(holdRate(ms, MOQ_HOLD), 1);
  for (const ms of [2_400, 2_500, 2_600]) assert.equal(holdRate(ms, HLS_HOLD), 1);
  assert.equal(holdRate(Number.NaN, HLS_HOLD), 1);
});

test("speeds up behind the target and slows down ahead of it, by at most 5%", () => {
  assert.equal(holdRate(350, MOQ_HOLD), 1.01);
  assert.equal(holdRate(400, MOQ_HOLD), 1.03);
  assert.equal(holdRate(500, MOQ_HOLD), 1.05);
  assert.equal(holdRate(5_000, MOQ_HOLD), 1.05);
  assert.equal(holdRate(200, MOQ_HOLD), 0.98);
  assert.equal(holdRate(0, MOQ_HOLD), 0.95);
  assert.equal(holdRate(4_500, HLS_HOLD), 1.05);
  assert.equal(holdRate(2_750, HLS_HOLD), 1.03);
  assert.equal(holdRate(1_000, HLS_HOLD), 0.95);
});

test("moves the MoQ delay by at most 5% of the time that passed", () => {
  // 2 s behind: 25 ms less delay per half second, the picture 5% fast.
  assert.equal(nextDelay(300, 2_300, 500, MOQ_HOLD), 275);
  // Ahead: more delay, 5% slow.
  assert.equal(nextDelay(300, 0, 500, MOQ_HOLD), 325);
  assert.equal(nextDelay(280, 300, 500, MOQ_HOLD), 280);
  assert.equal(nextDelay(10, 2_000, 500, MOQ_HOLD), 0);
});

test("brings a MoQ picture 30 ms late back to the target", () => {
  // The picture trails the delay by the time since its frame was due.
  const lag = 30;
  let delay = MOQ_HOLD.targetMs;
  for (let i = 0; i < 20; i++) delay = nextDelay(delay, delay + lag, 500, MOQ_HOLD);
  assert.ok(Math.abs(delay + lag - MOQ_HOLD.targetMs) <= MOQ_HOLD.deadbandMs);
});

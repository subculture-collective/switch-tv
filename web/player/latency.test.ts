import assert from "node:assert/strict";
import { test } from "node:test";
import { HLS_HOLD, holdRate } from "./latency.ts";

test("plays at normal speed near the target", () => {
  for (const ms of [2_400, 2_500, 2_600]) assert.equal(holdRate(ms, HLS_HOLD), 1);
  assert.equal(holdRate(Number.NaN, HLS_HOLD), 1);
});

test("speeds up behind the target and slows down ahead of it, by at most 5%", () => {
  assert.equal(holdRate(4_500, HLS_HOLD), 1.05);
  assert.equal(holdRate(2_750, HLS_HOLD), 1.03);
  assert.equal(holdRate(2_300, HLS_HOLD), 0.98);
  assert.equal(holdRate(1_000, HLS_HOLD), 0.95);
});

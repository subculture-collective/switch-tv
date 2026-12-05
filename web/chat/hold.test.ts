import assert from "node:assert/strict";
import { test } from "node:test";
import { Hold, MAX_HOLD_MS } from "./hold.ts";

const FRAME = 1_796_000_000_000;

function hold(...times: number[]) {
  const held = new Hold<{ received_at_ms: number }>();
  for (const time of times) held.add({ received_at_ms: time }, 0);
  return held;
}

function released(held: ReturnType<typeof hold>, frameTime: number | undefined, now: number) {
  return held.release(frameTime, now).map((message) => message.received_at_ms);
}

test("holds each message until the frame on screen passes its server time", () => {
  const held = hold(FRAME + 100, FRAME + 200);
  assert.deepEqual(released(held, FRAME + 99, 1), []);
  assert.deepEqual(released(held, FRAME + 100, 2), [FRAME + 100]);
  assert.deepEqual(released(held, FRAME + 150, 3), []);
  assert.deepEqual(released(held, FRAME + 250, 4), [FRAME + 200]);
});

test("releases a message the picture has already passed at once", () => {
  assert.deepEqual(released(hold(FRAME - 60_000), FRAME, 0), [FRAME - 60_000]);
});

test("releases everything while sync is off", () => {
  assert.deepEqual(released(hold(FRAME + 1, FRAME + 90_000), undefined, 0), [
    FRAME + 1,
    FRAME + 90_000,
  ]);
});

test("caps the hold when the picture stays behind or paused", () => {
  const held = hold(FRAME + 60_000);
  assert.deepEqual(released(held, FRAME, MAX_HOLD_MS - 1), []);
  assert.deepEqual(released(held, FRAME, MAX_HOLD_MS), [FRAME + 60_000]);
});

test("counts the cap from each message's arrival", () => {
  const held = hold(FRAME + 60_000);
  held.add({ received_at_ms: FRAME + 61_000 }, 1000);
  assert.deepEqual(released(held, FRAME, MAX_HOLD_MS), [FRAME + 60_000]);
  assert.deepEqual(released(held, FRAME, MAX_HOLD_MS + 1000), [FRAME + 61_000]);
});

test("releases older messages along with one that reaches the cap", () => {
  const held = hold(FRAME + 60_000);
  // Arrived later but was received earlier, as history read after joining can.
  held.add({ received_at_ms: FRAME + 50_000 }, 5000);
  held.add({ received_at_ms: FRAME + 70_000 }, 5000);
  assert.deepEqual(released(held, FRAME, MAX_HOLD_MS), [FRAME + 60_000, FRAME + 50_000]);
});

test("follows a clock that jumps", () => {
  const held = hold(FRAME + 1000, FRAME + 2000, FRAME + 3000);
  // Forwards, as when play resumes at the live edge: all it passed is due together.
  assert.deepEqual(released(held, FRAME + 2500, 1), [FRAME + 1000, FRAME + 2000]);
  // Backwards: the rest waits for the new clock, or for the cap.
  assert.deepEqual(released(held, FRAME - 600_000, 2), []);
  assert.deepEqual(released(held, FRAME - 600_000, MAX_HOLD_MS), [FRAME + 3000]);
});

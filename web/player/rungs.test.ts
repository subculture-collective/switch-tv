import assert from "node:assert/strict";
import { test } from "node:test";
import { overdueDownswitch, shownRung } from "./rungs.ts";

const high = { id: "high", width: 1280, height: 720, bitrate: 3_000_000 };
const low = { id: "low", width: 640, height: 360, bitrate: 600_000 };

test("names the rung on screen by the picture's size", () => {
  assert.equal(shownRung(low, [high, low], high), high);
  assert.equal(shownRung(low, [high, low], low), low);
  // Nothing matches, or nothing tells two rungs apart: take the selected one.
  assert.equal(shownRung(low, [high, low], { width: 2, height: 2 }), low);
  const twin = { ...high, id: "twin" };
  assert.equal(shownRung(twin, [high, twin], high), twin);
});

test("calls a switch down overdue only after the whole wait", () => {
  const overdue = overdueDownswitch(2000);
  assert.equal(overdue(high, low, 0), false);
  assert.equal(overdue(high, low, 1999), false);
  assert.equal(overdue(high, low, 2000), true);
  // Waits afresh afterwards.
  assert.equal(overdue(high, low, 2100), false);
});

test("starts over when the selection goes back, and never hurries a switch up", () => {
  const overdue = overdueDownswitch(2000);
  overdue(high, low, 0);
  overdue(high, high, 1000);
  assert.equal(overdue(high, low, 2500), false);
  assert.equal(overdue(low, high, 9000), false);
  assert.equal(overdue(low, high, 99_000), false);
  assert.equal(overdue(high, { id: "unknown" }, 200_000), false);
  assert.equal(overdue(high, { id: "unknown" }, 300_000), false);
});

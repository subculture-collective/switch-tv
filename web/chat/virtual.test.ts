import assert from "node:assert/strict";
import { test } from "node:test";
import { ESTIMATE, LogView, OVERSCAN } from "./virtual.ts";

const VIEWPORT = 10 * ESTIMATE;

const rows = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => ({ id: `${from + i}` }));

function log(count: number) {
  const view = new LogView();
  view.resize(VIEWPORT);
  const lines = rows(0, count);
  view.update(lines);
  return { view, lines };
}

/** Where a line's top is on screen, below the top of the log. */
function screenTop(view: LogView, lines: { id: string }[], id: string, heights = {}) {
  let top = 0;
  for (const line of lines) {
    if (line.id === id) return top - (view.top() ?? Number.NaN);
    top += (heights as Record<string, number>)[line.id] ?? ESTIMATE;
  }
  throw new Error(`no line ${id}`);
}

test("mounts a few dozen of 5,000 lines, following and paused", () => {
  const { view } = log(5000);
  const most = Math.ceil((VIEWPORT + 2 * OVERSCAN) / ESTIMATE) + 2;

  const following = view.slice();
  assert.equal(following.end, 5000);
  assert.equal(following.below, 0);
  assert.equal(following.above, following.start * ESTIMATE);
  assert.ok(following.end - following.start <= most);
  assert.equal(view.top(), null);

  view.scrolled(1000 * ESTIMATE + 5, false);
  const paused = view.slice();
  assert.ok(paused.start <= 1000 - 10 && paused.end >= 1000 + 20, JSON.stringify(paused));
  assert.ok(paused.end - paused.start <= most);
  assert.equal(paused.below, (5000 - paused.end) * ESTIMATE);
  assert.equal(view.top(), 1000 * ESTIMATE + 5);
});

test("counts the lines that come while paused, until the log follows again", () => {
  const { view } = log(100);
  view.update(rows(0, 101));
  assert.equal(view.unseen, 0);

  view.scrolled(0, false);
  assert.equal(view.paused, true);
  view.update(rows(0, 105));
  assert.equal(view.unseen, 4);
  // Scrolling further while paused keeps the count.
  view.scrolled(ESTIMATE, false);
  assert.equal(view.unseen, 4);
  // A new line that a moderator deletes no longer counts.
  view.update(rows(0, 105).filter((row) => row.id !== "103"));
  assert.equal(view.unseen, 3);

  view.scrolled(0, true);
  assert.equal(view.paused, false);
  assert.equal(view.unseen, 0);
});

test("keeps the view still when lines leave or change height above it", () => {
  const { view, lines } = log(100);
  view.scrolled(40 * ESTIMATE + 5, false);

  const without = lines.filter((line) => line.id !== "3");
  view.update(without);
  assert.equal(screenTop(view, without, "40"), -5);

  assert.equal(view.measure("10", 80), true);
  assert.equal(view.measure("10", 80), false);
  assert.equal(screenTop(view, without, "40", { 10: 80 }), -5);
});

test("a line cut off by the top edge grows out of view, unless it fills the log", () => {
  const { view, lines } = log(100);
  view.scrolled(40 * ESTIMATE + 5, false);
  view.measure("40", 80);
  assert.equal(screenTop(view, lines, "41", { 40: 80 }), ESTIMATE - 5);

  view.measure("40", 2 * VIEWPORT);
  view.scrolled(40 * ESTIMATE + 5, false);
  assert.equal(screenTop(view, lines, "40", { 40: 2 * VIEWPORT }), -5);
  view.measure("40", 3 * VIEWPORT);
  assert.equal(screenTop(view, lines, "40", { 40: 3 * VIEWPORT }), -5);
});

test("keeps the next line still when the held one goes", () => {
  const { view, lines } = log(100);
  view.measure("40", 50);
  view.scrolled(40 * ESTIMATE + 5, false);
  assert.equal(screenTop(view, lines, "41", { 40: 50 }), 45);

  const without = lines.filter((line) => line.id !== "40");
  view.update(without);
  assert.equal(screenTop(view, without, "41"), 45);
});

test("holds the line before when the last ones go, and follows when all go", () => {
  const { view, lines } = log(100);
  view.jumpTo("99");
  view.update(lines.slice(0, 99));
  assert.equal(view.paused, true);
  view.update(rows(200, 210));
  assert.equal(view.paused, false);
});

test("jumps to a loaded line, and mounts enough above one near the end", () => {
  const { view, lines } = log(500);
  assert.equal(view.jumpTo("nothing"), false);
  assert.equal(view.paused, false);

  assert.equal(view.jumpTo("200"), true);
  assert.equal(Math.round(screenTop(view, lines, "200")), Math.round(VIEWPORT / 3));
  const { start, end } = view.slice();
  assert.ok(start < 200 && end > 200);

  view.jumpTo("499");
  const last = view.slice();
  // The browser stops at the end, with a whole viewport of rows above the last one.
  assert.ok((last.end - last.start) * ESTIMATE >= VIEWPORT + OVERSCAN);
});

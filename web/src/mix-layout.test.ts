import assert from "node:assert/strict";
import { test } from "node:test";
import { fit, layout } from "./mix-layout.ts";

test("one participant fills the picture", () => {
  assert.deepEqual(layout(1), [{ x: 0, y: 0, width: 1280, height: 720 }]);
});

test("two sit side by side, centred vertically", () => {
  assert.deepEqual(layout(2), [
    { x: 0, y: 180, width: 640, height: 360 },
    { x: 640, y: 180, width: 640, height: 360 },
  ]);
});

test("three: two above, one centred below", () => {
  assert.deepEqual(layout(3), [
    { x: 0, y: 0, width: 640, height: 360 },
    { x: 640, y: 0, width: 640, height: 360 },
    { x: 320, y: 360, width: 640, height: 360 },
  ]);
});

test("every tile stays inside the picture", () => {
  for (let n = 1; n <= 10; n++) {
    const tiles = layout(n);
    assert.equal(tiles.length, n);
    for (const t of tiles) {
      assert.ok(t.x >= 0 && t.y >= 0 && t.x + t.width <= 1280 && t.y + t.height <= 720, `${n}`);
    }
  }
  assert.deepEqual(layout(0), []);
});

test("a portrait camera is fitted whole into its tile", () => {
  assert.deepEqual(fit(720, 1280, { x: 640, y: 180, width: 640, height: 360 }), {
    x: 859,
    y: 180,
    width: 203,
    height: 360,
  });
});

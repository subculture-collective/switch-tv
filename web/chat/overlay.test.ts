import assert from "node:assert/strict";
import { test } from "node:test";
import { overlayOptions } from "./overlay.ts";

test("a stream with no options gets the defaults", () => {
  assert.deepEqual(overlayOptions("?broadcast=alice.hang"), {
    broadcast: "alice.hang",
    size: 24,
    fade: 0,
  });
});

test("size and fade are read and kept within their limits", () => {
  const read = (query: string) => overlayOptions(`?broadcast=a.hang&${query}`);
  assert.deepEqual(read("size=40&fade=10"), { broadcast: "a.hang", size: 40, fade: 10 });
  assert.deepEqual(read("size=2&fade=0.2"), { broadcast: "a.hang", size: 12, fade: 1 });
  assert.deepEqual(read("size=9000&fade=99999"), { broadcast: "a.hang", size: 120, fade: 3600 });
  // Never, for 0, a negative number, and anything that is not a number.
  assert.deepEqual(read("fade=0"), { broadcast: "a.hang", size: 24, fade: 0 });
  assert.deepEqual(read("size=big&fade=-5"), { broadcast: "a.hang", size: 24, fade: 0 });
  assert.deepEqual(read("size=&fade=Infinity"), { broadcast: "a.hang", size: 24, fade: 0 });
});

test("a missing or wrong broadcast gives a message", () => {
  for (const query of ["", "?size=30", "?broadcast=", "?broadcast=%20", "?broadcast=a%20b.hang"]) {
    assert.ok("problem" in overlayOptions(query), query);
  }
  assert.deepEqual(overlayOptions("?broadcast=a%20b.hang"), {
    problem: "“a b.hang” is not a stream name. Check ?broadcast= in this address.",
  });
});

test("the chat of a ladder is its first stream's", () => {
  assert.ok("broadcast" in overlayOptions("?broadcast=live.hang/transcode.hang"));
  assert.ok("problem" in overlayOptions("?broadcast=/live.hang"));
});

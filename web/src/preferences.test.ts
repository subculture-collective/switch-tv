import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getCaptions,
  getMature,
  getQuality,
  getTheater,
  listable,
  rungFor,
  setCaptions,
  setMature,
  setQuality,
  setTheater,
} from "./preferences.ts";
import { type SearchResults, withoutMature } from "./search.ts";

function memory(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  } as Storage;
}

test("defaults apply when nothing is saved", () => {
  const s = memory();
  assert.equal(getMature(s), "ask");
  assert.equal(getQuality(s), "auto");
  assert.equal(getCaptions(s), false);
  assert.equal(getTheater(s), false);
});

test("saved choices read back", () => {
  const s = memory();
  setMature("hide", s);
  setQuality("720", s);
  setCaptions(true, s);
  setTheater(true, s);
  assert.equal(getMature(s), "hide");
  assert.equal(getQuality(s), "720");
  assert.equal(getCaptions(s), true);
  assert.equal(getTheater(s), true);
});

test("theater reads what the watch page stores", () => {
  // useStored writes JSON.
  assert.equal(getTheater({ getItem: () => "true" }), true);
});

test("junk or throwing storage reads as the default", () => {
  assert.equal(getMature({ getItem: () => '"loud"' }), "ask");
  assert.equal(getQuality({ getItem: () => "not json" }), "auto");
  assert.equal(getCaptions({ getItem: () => '"yes"' }), false);
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  };
  assert.equal(getMature(broken), "ask");
  setMature("show", broken);
});

test("the starting rung is the tallest that fits the choice", () => {
  const rungs = [
    { id: "a", height: 1080 },
    { id: "b", height: 720 },
    { id: "c", height: 360 },
  ];
  assert.equal(rungFor(rungs, "auto"), undefined);
  assert.equal(rungFor(rungs, "720")?.id, "b");
  assert.equal(rungFor(rungs, "480")?.id, "c");
  assert.equal(rungFor(rungs, "1080")?.id, "a");
});

test("a choice below every rung takes the shortest; unknown heights stay automatic", () => {
  const rungs = [
    { id: "a", height: 720 },
    { id: "b", height: 480 },
  ];
  assert.equal(rungFor(rungs, "360")?.id, "b");
  assert.equal(rungFor([{ id: "a", height: undefined }], "720"), undefined);
  assert.equal(rungFor([], "720"), undefined);
});

test("hide leaves mature streams out of a listing", () => {
  const items = [{ n: 1, mature: true }, { n: 2, mature: false }, { n: 3 }];
  assert.deepEqual(
    listable(items, "hide").map((i) => i.n),
    [2, 3],
  );
  assert.equal(listable(items, "ask").length, 3);
  assert.equal(listable(items, "show").length, 3);
});

test("search without mature drops the stream and shows its channel offline", () => {
  const results: SearchResults = {
    query: "a",
    suggestions: [],
    channels: [
      { name: "adult", broadcast: "adult.hang", live: true, viewers: 5 },
      { name: "plain", broadcast: "plain.hang", live: true, viewers: 2 },
    ],
    live: [
      { name: "adult", broadcast: "adult.hang", viewers: 5, mature: true },
      { name: "plain", broadcast: "plain.hang", viewers: 2, mature: false },
    ],
    categories: [],
    clips: [],
  };
  assert.equal(withoutMature(results, false), results);
  const hidden = withoutMature(results, true);
  assert.deepEqual(
    hidden.live.map((s) => s.broadcast),
    ["plain.hang"],
  );
  assert.equal(hidden.channels[0]?.live, false);
  assert.equal(hidden.channels[1]?.live, true);
});

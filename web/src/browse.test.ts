import assert from "node:assert/strict";
import { test } from "node:test";
import { browsePage, parseSort, sortChannels } from "./browse.ts";

const channels = [
  { broadcast: "a.hang", viewers: 1, started_at: "2026-12-08T10:00:00Z" },
  { broadcast: "b.hang", viewers: 5, started_at: "2026-12-08T08:00:00Z" },
  { broadcast: "c.hang", viewers: 5, started_at: "2026-12-08T12:00:00Z" },
  { broadcast: "d.hang", viewers: 0 },
];

test("the sort is read back, and an unknown one is viewers", () => {
  assert.equal(parseSort("?sort=recent"), "recent");
  assert.equal(parseSort("?sort=nope"), "viewers");
  assert.equal(parseSort(""), "viewers");
});

test("the viewers sort is left out of the address", () => {
  assert.equal(browsePage("viewers"), "/directory.html");
  assert.equal(browsePage("recent"), "/directory.html?sort=recent");
});

test("sorts by viewers with ties by name, or newest first", () => {
  const names = (sort: "viewers" | "recent") =>
    sortChannels(channels, sort).map((c) => c.broadcast);
  assert.deepEqual(names("viewers"), ["b.hang", "c.hang", "a.hang", "d.hang"]);
  // A channel with no start time goes last.
  assert.deepEqual(names("recent"), ["c.hang", "a.hang", "b.hang", "d.hang"]);
  // The list given is left as it was.
  assert.equal(channels[0]?.broadcast, "a.hang");
});

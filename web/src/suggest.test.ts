import assert from "node:assert/strict";
import { test } from "node:test";
import type { SearchResults } from "./search.ts";
import { addRecent, clearRecent, loadRecent, moveActive, suggestions } from "./suggest.ts";

function memory(initial?: string) {
  const data = new Map<string, string>(initial ? [["zaal.recent-searches", initial]] : []);
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const results: SearchResults = {
  query: "al",
  suggestions: [],
  channels: [
    { name: "alice", broadcast: "alice.hang", live: true, viewers: 2 },
    { name: "alan", broadcast: "alan.hang", live: false, viewers: 0 },
  ],
  live: [{ name: "alice", broadcast: "alice.hang", viewers: 2 }],
  categories: [{ name: "Jazz", slug: "jazz" }],
  clips: [],
};

test("suggestions are channels then categories, with live channels marked", () => {
  const list = suggestions(results);
  assert.deepEqual(
    list.map((s) => [s.label, s.href, s.live?.viewers]),
    [
      ["alice", "/channel.html?name=alice", 2],
      ["alan", "/channel.html?name=alan", undefined],
      ["Jazz", "/category.html?name=jazz", undefined],
    ],
  );
});

test("at most six suggestions", () => {
  const channels = Array.from({ length: 9 }, (_, i) => ({
    name: `c${i}`,
    broadcast: `c${i}.hang`,
    live: false,
    viewers: 0,
  }));
  assert.equal(suggestions({ ...results, channels }).length, 6);
});

test("recent searches keep the newest first, once each, five at most", () => {
  const store = memory();
  for (const t of ["a1", "b2", "c3", "d4", "e5", "f6"]) addRecent(store, t);
  addRecent(store, "  D4 ");
  addRecent(store, "   ");
  assert.deepEqual(loadRecent(store), ["D4", "f6", "e5", "c3", "b2"]);
  clearRecent(store);
  assert.deepEqual(loadRecent(store), []);
});

test("unreadable stored recents are none", () => {
  assert.deepEqual(loadRecent(memory("not json")), []);
  assert.deepEqual(loadRecent(memory('{"a":1}')), []);
  assert.deepEqual(loadRecent(memory('["x",3]')), ["x"]);
});

test("arrow keys wrap through the options", () => {
  assert.equal(moveActive(-1, 3, "ArrowDown"), 0);
  assert.equal(moveActive(2, 3, "ArrowDown"), 0);
  assert.equal(moveActive(-1, 3, "ArrowUp"), 2);
  assert.equal(moveActive(0, 3, "ArrowUp"), 2);
  assert.equal(moveActive(0, 0, "ArrowDown"), -1);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  firstHit,
  hits,
  isEmpty,
  parseSearchQuery,
  relatedSearches,
  type SearchResults,
  searchPage,
} from "./search.ts";

const none: SearchResults = {
  query: "zz",
  suggestions: [],
  channels: [],
  live: [],
  categories: [],
  clips: [],
};

test("the query is read back, and an unknown tab is All", () => {
  assert.deepEqual(parseSearchQuery("?q=jazz+%26+more&tab=clips"), {
    term: "jazz & more",
    tab: "clips",
  });
  assert.deepEqual(parseSearchQuery("?q=a&tab=nope"), { term: "a", tab: "all" });
  assert.deepEqual(parseSearchQuery(""), { term: "", tab: "all" });
});

test("the page address keeps the tab, and All needs none", () => {
  assert.equal(searchPage("a b"), "/search.html?q=a+b");
  assert.equal(searchPage("a", "live"), "/search.html?q=a&tab=live");
});

test("hits link to the channel, the player and the clip", () => {
  const results: SearchResults = {
    ...none,
    channels: [{ name: "Alice", broadcast: "alice.hang", live: true, viewers: 1 }],
    live: [{ name: "Alice", broadcast: "alice.hang", viewers: 2 }],
    categories: [
      { name: "Chess", slug: "chess", channels: 2, viewers: 5 },
      { name: "Go", slug: "go", channels: 0, viewers: 0 },
    ],
    clips: [
      {
        id: "c1",
        broadcast: "alice.hang",
        by: "dave",
        duration_ms: 65000,
        page: "/clip.html?id=c1",
      },
    ],
  };
  const groups = hits(results);
  assert.equal(groups.channels[0]?.href, "/channel.html?name=alice");
  assert.equal(groups.channels[0]?.note, "live, 1 viewer");
  assert.equal(groups.live[0]?.href, "/?broadcast=alice.hang");
  assert.equal(groups.live[0]?.note, "2 viewers");
  assert.equal(groups.clips[0]?.note, "1:05");
  assert.equal(groups.categories[0]?.href, "/category.html?name=chess");
  assert.equal(groups.categories[0]?.note, "2 live, 5 viewers");
  assert.equal(groups.categories[1]?.note, "");
  assert.equal(firstHit(results)?.href, "/channel.html?name=alice");
  assert.equal(firstHit(none), undefined);
});

test("suggestions alone are not results", () => {
  assert.equal(isEmpty({ ...none, suggestions: ["alice"] }), true);
  assert.equal(isEmpty({ ...none, categories: [{ name: "Music", slug: "music" }] }), false);
});

test("related searches skip the term and repeats, and stop at five", () => {
  assert.deepEqual(relatedSearches("alicx", ["Alice"], ["bob", "alice", "Carol"]), [
    "Alice",
    "alic",
    "bob",
    "Carol",
  ]);
  assert.deepEqual(relatedSearches("zz", [], ["a", "b", "c", "d", "e", "f"]), [
    "a",
    "b",
    "c",
    "d",
    "e",
  ]);
  assert.deepEqual(relatedSearches("Bob", [], ["bob"]), ["Bo"]);
});

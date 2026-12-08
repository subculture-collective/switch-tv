import assert from "node:assert/strict";
import { test } from "node:test";
import { broadcastOf, channelOf, channelPage, parseChannelQuery } from "./channel.ts";

test("channel names drop the .hang ending", () => {
  assert.equal(channelOf("alice.hang"), "alice");
  assert.equal(channelOf("alice"), "alice");
  assert.equal(broadcastOf("Alice"), "alice.hang");
});

test("the page address keeps the tab, and home needs none", () => {
  assert.equal(channelPage("alice.hang"), "/channel.html?name=alice");
  assert.equal(channelPage("alice.hang", "clips"), "/channel.html?name=alice&tab=clips");
});

test("the query is read back, and an unknown tab is home", () => {
  assert.deepEqual(parseChannelQuery("?name=alice&tab=about"), {
    name: "alice",
    tab: "about",
    sort: "recent",
  });
  assert.deepEqual(parseChannelQuery("?name=alice&tab=nope"), {
    name: "alice",
    tab: "home",
    sort: "recent",
  });
  assert.deepEqual(parseChannelQuery(""), { name: "", tab: "home", sort: "recent" });
});

test("the videos sort is kept in the address, and recent needs none", () => {
  assert.equal(
    channelPage("alice.hang", "videos", "popular"),
    "/channel.html?name=alice&tab=videos&sort=popular",
  );
  assert.equal(
    channelPage("alice.hang", "videos", "recent"),
    "/channel.html?name=alice&tab=videos",
  );
  // Only the videos tab has a sort.
  assert.equal(channelPage("alice.hang", "clips", "popular"), "/channel.html?name=alice&tab=clips");
  assert.equal(parseChannelQuery("?name=alice&tab=videos&sort=popular").sort, "popular");
  assert.equal(parseChannelQuery("?name=alice&tab=videos&sort=nope").sort, "recent");
});

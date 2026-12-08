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
    clips: { sort: "recent", window: "all" },
  });
  assert.deepEqual(parseChannelQuery("?name=alice&tab=nope"), {
    name: "alice",
    tab: "home",
    sort: "recent",
    clips: { sort: "recent", window: "all" },
  });
  assert.deepEqual(parseChannelQuery(""), {
    name: "",
    tab: "home",
    sort: "recent",
    clips: { sort: "recent", window: "all" },
  });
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

test("the clips sort and window are kept in the address, and the defaults need none", () => {
  assert.equal(
    channelPage("alice.hang", "clips", "recent", { sort: "top", window: "7d" }),
    "/channel.html?name=alice&tab=clips&sort=top&window=7d",
  );
  assert.equal(
    channelPage("alice.hang", "clips", "recent", { sort: "recent", window: "all" }),
    "/channel.html?name=alice&tab=clips",
  );
  // Only the clips tab has them.
  assert.equal(
    channelPage("alice.hang", "videos", "recent", { sort: "top", window: "24h" }),
    "/channel.html?name=alice&tab=videos",
  );
  assert.deepEqual(parseChannelQuery("?name=alice&tab=clips&sort=top&window=30d").clips, {
    sort: "top",
    window: "30d",
  });
  assert.deepEqual(parseChannelQuery("?name=alice&tab=clips&sort=nope&window=1y").clips, {
    sort: "recent",
    window: "all",
  });
});

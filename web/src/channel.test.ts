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
  assert.deepEqual(parseChannelQuery("?name=alice&tab=about"), { name: "alice", tab: "about" });
  assert.deepEqual(parseChannelQuery("?name=alice&tab=nope"), { name: "alice", tab: "home" });
  assert.deepEqual(parseChannelQuery(""), { name: "", tab: "home" });
});

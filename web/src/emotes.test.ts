import assert from "node:assert/strict";
import { test } from "node:test";
import { base64Of, channelOf, emotesPath } from "./emotes.ts";

test("a channel is the display name in lower case", () => {
  assert.equal(channelOf("Alice_1"), "alice_1");
});

test("emotesPath names the list and one emote", () => {
  assert.equal(emotesPath("alice_1"), "/api/channels/alice_1/emotes");
  assert.equal(emotesPath("alice_1", "Wave"), "/api/channels/alice_1/emotes/Wave");
});

test("base64Of matches Buffer's, also past one piece", () => {
  const bytes = new Uint8Array(0x8000 * 2 + 3).map((_, i) => i * 7);
  assert.equal(base64Of(bytes), Buffer.from(bytes).toString("base64"));
  assert.equal(base64Of(new Uint8Array()), "");
});

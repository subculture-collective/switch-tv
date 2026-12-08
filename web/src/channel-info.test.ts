import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ChannelInfo,
  channelOfStream,
  hasAbout,
  infoPath,
  languageName,
  parseTags,
} from "./channel-info.ts";

test("infoPath names a channel's info", () => {
  assert.equal(infoPath("alice_1"), "/api/channels/alice_1/info");
});

test("channelOfStream finds the channel of a user's stream only", () => {
  assert.equal(channelOfStream("alice_1.hang"), "alice_1");
  assert.equal(channelOfStream("Alice.hang"), undefined);
  assert.equal(channelOfStream("alice.hang/transcode.hang"), undefined);
  assert.equal(channelOfStream("live"), undefined);
});

test("parseTags splits on commas and spaces and drops a leading #", () => {
  assert.deepEqual(parseTags(" PB, chill  #English,,日本語 "), [
    "PB",
    "chill",
    "English",
    "日本語",
  ]);
  assert.deepEqual(parseTags(""), []);
});

test("languageName names known codes and keeps others", () => {
  assert.equal(languageName("en"), "English");
  assert.equal(languageName("eo"), "eo");
});

test("hasAbout is false for a channel that wrote nothing", () => {
  const empty: ChannelInfo = {
    title: "Live",
    category: "",
    tags: [],
    language: "",
    mature: false,
    avatar_url: "",
    about: "",
    links: [],
    panels: [],
  };
  assert.equal(hasAbout(empty), false);
  assert.equal(hasAbout({ ...empty, about: "Hi" }), true);
  assert.equal(hasAbout({ ...empty, links: [{ label: "x", url: "https://x.example" }] }), true);
});

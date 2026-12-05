import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, vodPage } from "./past.ts";

test("formatDuration writes M:SS and H:MM:SS", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(14_600), "0:15");
  assert.equal(formatDuration(61_000), "1:01");
  assert.equal(formatDuration(3_723_000), "1:02:03");
});

test("vodPage names the stream and recording", () => {
  assert.equal(
    vodPage("alice.hang", "20261205T211135.123456Z"),
    "/vod.html?broadcast=alice.hang&recording=20261205T211135.123456Z",
  );
});

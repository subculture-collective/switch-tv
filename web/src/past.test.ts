import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, formatViews, pastBroadcasts, sortRecordings, vodPage } from "./past.ts";

test("sortRecordings puts the newest first, or the most played with the newest among equals", () => {
  const at = (id: string, started_at: string | null, views?: number) => ({
    id,
    started_at,
    views,
    duration_ms: 1,
    playlist: "",
  });
  const list = [
    at("a", "2026-12-01T00:00:00Z", 5),
    at("b", "2026-12-03T00:00:00Z", 1),
    at("c", "2026-12-02T00:00:00Z", 5),
    at("d", null),
  ];
  assert.deepEqual(
    sortRecordings(list, "recent").map((r) => r.id),
    ["b", "c", "a", "d"],
  );
  assert.deepEqual(
    sortRecordings(list, "popular").map((r) => r.id),
    ["c", "a", "b", "d"],
  );
  assert.deepEqual(
    list.map((r) => r.id),
    ["a", "b", "c", "d"],
  );
});

test("formatViews counts one view and many", () => {
  assert.equal(formatViews(0), "0 views");
  assert.equal(formatViews(1), "1 view");
  assert.equal(formatViews(12), "12 views");
});

test("formatDuration writes M:SS and H:MM:SS", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(14_600), "0:15");
  assert.equal(formatDuration(61_000), "1:01");
  assert.equal(formatDuration(3_723_000), "1:02:03");
});

test("vodPage names the stream and recording", () => {
  assert.equal(
    vodPage("alice.hang", "20261205T211135.123456Z"),
    "/?broadcast=alice.hang&recording=20261205T211135.123456Z",
  );
});

test("vodPage adds a whole-second start time only when it is after the start", () => {
  assert.match(vodPage("alice.hang", "r1", 12.9), /&t=12$/);
  assert.doesNotMatch(vodPage("alice.hang", "r1", 0), /[/t=/?]t=/);
  assert.doesNotMatch(vodPage("alice.hang", "r1", -3), /[/t=/?]t=/);
});

test("pastBroadcasts asks for the live recording too only when told to", async (t) => {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    return Response.json({ recordings: [] });
  });
  await pastBroadcasts("alice.hang");
  await pastBroadcasts("alice.hang", { live: true });
  assert.deepEqual(asked, [
    "/api/vods?broadcast=alice.hang",
    "/api/vods?broadcast=alice.hang&live=1",
  ]);
});

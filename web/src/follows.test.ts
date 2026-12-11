import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Followed,
  followedOf,
  isFollowing,
  lastLiveText,
  parsePending,
  pendingMs,
  recommended,
  sameOriginPath,
  sortFollowed,
  withFollow,
  withoutFollow,
} from "./follows.ts";

const channel = (name: string, rest: Partial<Followed> = {}): Followed =>
  followedOf({ name, broadcast: `${name.toLowerCase()}.hang`, ...rest });

test("live channels come first, the most watched first, then the most recently live", () => {
  const sorted = sortFollowed([
    channel("Old", { last_live_at: "2026-11-01T10:00:00Z" }),
    channel("Few", { live: true, viewers: 2 }),
    channel("Recent", { last_live_at: "2026-12-01T10:00:00Z" }),
    channel("Many", { live: true, viewers: 9 }),
    channel("Never"),
  ]);
  assert.deepEqual(
    sorted.map((c) => c.name),
    ["Many", "Few", "Recent", "Old", "Never"],
  );
});

test("a channel that goes live moves to the top", () => {
  const before = [channel("A", { live: true, viewers: 5 }), channel("B")];
  const after = sortFollowed(
    before.map((c) => (c.name === "B" ? { ...c, live: true, viewers: 50 } : c)),
  );
  assert.equal(after[0]?.name, "B");
});

test("a follow is added in order and once, and removed by broadcast", () => {
  const list = [channel("A", { live: true, viewers: 5 })];
  const added = withFollow(list, channel("B", { live: true, viewers: 8 }));
  assert.deepEqual(
    added.map((c) => c.name),
    ["B", "A"],
  );
  assert.equal(withFollow(added, channel("B")), added);
  assert.equal(isFollowing(added, "b.hang"), true);
  assert.deepEqual(withoutFollow(added, "b.hang"), list);
  assert.equal(isFollowing(list, "b.hang"), false);
});

test("a new entry has the fields the list needs", () => {
  assert.deepEqual(followedOf({ name: "A", broadcast: "a.hang", category: "Chess" }), {
    name: "A",
    broadcast: "a.hang",
    live: false,
    viewers: 0,
    started_at: null,
    last_live_at: null,
    title: "",
    category: "Chess",
    tags: [],
    language: "",
    mature: false,
    notify: true,
  });
});

test("a seed with unknown fields keeps the defaults", () => {
  const entry = followedOf({ name: "A", broadcast: "a.hang", category: undefined, viewers: 4 });
  assert.equal(entry.category, "");
  assert.equal(entry.viewers, 4);
});

test("an offline channel says when it was last live", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  assert.equal(lastLiveText("2026-12-07T12:00:00Z", now), "Last live 3 days ago");
  assert.equal(lastLiveText("2026-12-09T12:00:00Z", now), "Last live yesterday");
  assert.equal(lastLiveText("2026-12-10T09:00:00Z", now), "Last live 3 hours ago");
  assert.equal(lastLiveText("2026-12-10T11:30:00Z", now), "Last live 30 minutes ago");
  assert.equal(lastLiveText("2026-12-10T11:59:50Z", now), "Last live just now");
  assert.equal(lastLiveText(null, now), "No past broadcast known");
});

const origin = "https://zaal.example";

test("only paths on this site are taken", () => {
  assert.equal(sameOriginPath("/?broadcast=a.hang", origin), "/?broadcast=a.hang");
  assert.equal(sameOriginPath("/directory.html", origin), "/directory.html");
  for (const bad of [
    "//evil.example/x",
    "/\\evil.example",
    "/.//evil.example/x",
    "/\t/evil.example",
    "https://evil.example/",
    "javascript:alert(1)",
    "directory.html",
    "",
    42,
    undefined,
  ]) {
    assert.equal(sameOriginPath(bad, origin), undefined, String(bad));
  }
});

test("recommends the live channels the viewer does not follow, but not their own", () => {
  const live = ["a.hang", "b.hang", "me.hang", "c.hang"].map((broadcast) => ({ broadcast }));
  const names = (followed: Followed[], own?: string) =>
    recommended(live, followed, own).map(({ broadcast }) => broadcast);
  assert.deepEqual(names([channel("B")], "me.hang"), ["a.hang", "c.hang"]);
  assert.deepEqual(names([]), ["a.hang", "b.hang", "me.hang", "c.hang"]);
});

test("a stored click is used while recent and whole, and not otherwise", () => {
  const now = 1_000_000_000;
  const click = { broadcast: "a.hang", name: "A", path: "/?broadcast=a.hang", at: now - 1000 };
  assert.deepEqual(parsePending(JSON.stringify(click), now, origin), click);
  assert.equal(parsePending(null, now, origin), undefined);
  assert.equal(parsePending("not json", now, origin), undefined);
  assert.equal(
    parsePending(JSON.stringify({ ...click, at: now - pendingMs - 1 }), now, origin),
    undefined,
  );
  assert.equal(parsePending(JSON.stringify({ ...click, at: now + 5000 }), now, origin), undefined);
  assert.equal(
    parsePending(JSON.stringify({ ...click, path: "//evil.example" }), now, origin),
    undefined,
  );
  assert.equal(parsePending(JSON.stringify({ ...click, broadcast: 1 }), now, origin), undefined);
});

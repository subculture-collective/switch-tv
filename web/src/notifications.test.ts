import assert from "node:assert/strict";
import { test } from "node:test";
import { followedOf } from "./follows.ts";
import { notificationsOf, readLimit, sessionKey, unreadOf, withRead } from "./notifications.ts";

const live = (name: string, started_at: string) =>
  followedOf({ name, broadcast: `${name.toLowerCase()}.hang`, live: true, viewers: 1, started_at });

test("each live session of a followed channel is one notification, the newest first", () => {
  const list = notificationsOf([
    live("Old", "2026-12-08T10:00:00Z"),
    followedOf({ name: "Off", broadcast: "off.hang" }),
    live("New", "2026-12-08T11:00:00Z"),
    // Live with no start time: not a session the bell can tell from another.
    followedOf({ name: "NoStart", broadcast: "nostart.hang", live: true }),
  ]);
  assert.deepEqual(
    list.map((n) => n.channel.name),
    ["New", "Old"],
  );
  assert.equal(list[0]?.key, "new.hang|2026-12-08T11:00:00Z");
});

test("a channel with notifications off has no notification", () => {
  const silenced = { ...live("Quiet", "2026-12-08T10:00:00Z"), notify: false };
  assert.deepEqual(
    notificationsOf([silenced, live("Loud", "2026-12-08T10:00:00Z")]).map((n) => n.channel.name),
    ["Loud"],
  );
});

test("unread are those not marked read, and a new session of the same channel is unread", () => {
  const first = live("Alice", "2026-12-08T10:00:00Z");
  const read = [sessionKey(first)];
  assert.equal(unreadOf(notificationsOf([first]), read).length, 0);
  const second = live("Alice", "2026-12-08T15:00:00Z");
  assert.deepEqual(
    unreadOf(notificationsOf([second]), read).map((n) => n.key),
    [sessionKey(second)],
  );
});

test("read marks are added once, and the oldest drop past the limit", () => {
  assert.deepEqual(withRead(["a"], ["a", "b", "b"]), ["a", "b"]);
  assert.deepEqual(withRead(["a"], ["a"]), ["a"]);
  const many = Array.from({ length: readLimit }, (_, i) => `k${i}`);
  const next = withRead(many, ["new"]);
  assert.equal(next.length, readLimit);
  assert.equal(next[0], "k1");
  assert.equal(next.at(-1), "new");
});

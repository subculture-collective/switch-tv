import assert from "node:assert/strict";
import { test } from "node:test";
import { loadReplay, type ReplayMessage, reached } from "./replay.ts";

const message = (id: string, at: number): ReplayMessage => ({
  id,
  user_id: "u-alice",
  user: "alice",
  text: id,
  color: "teal",
  badges: [],
  received_at_ms: at,
});

test("loadReplay follows the pages and sorts by server time", async () => {
  const calls: unknown[] = [];
  const pages = [
    { messages: [message("a", 10), message("c", 30)], next: 7 },
    // Approved late, so logged after c.
    { messages: [message("b", 20)], next: 0 },
  ];
  const got = await loadReplay(
    async (method, data) => {
      calls.push({ method, data });
      return { data: pages[calls.length - 1] };
    },
    "chat:alice.hang",
    5,
    50,
  );
  assert.deepEqual(
    got.map((m) => m.id),
    ["a", "b", "c"],
  );
  assert.deepEqual(calls, [
    {
      method: "chat:replay",
      data: { channel: "chat:alice.hang", from_ms: 5, to_ms: 50, after: 0 },
    },
    {
      method: "chat:replay",
      data: { channel: "chat:alice.hang", from_ms: 5, to_ms: 50, after: 7 },
    },
  ]);
});

test("reached counts the messages at or before the frame's time", () => {
  const messages = [message("a", 10), message("b", 20), message("c", 20), message("d", 30)];
  assert.equal(reached(messages, 9), 0);
  assert.equal(reached(messages, 10), 1);
  assert.equal(reached(messages, 25), 3);
  assert.equal(reached(messages, 99), 4);
  // Seeking back hides them again.
  assert.equal(reached(messages, 15), 1);
  assert.equal(reached(messages, undefined), 4);
  assert.equal(reached([], 10), 0);
});

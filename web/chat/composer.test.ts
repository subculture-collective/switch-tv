import assert from "node:assert/strict";
import { test } from "node:test";
import { countChars, formatWait, roomRules, sendBlock } from "./composer.ts";
import { describeRefusal, openRoom } from "./room.ts";

const NOW = 1_796_000_000_000;

test("counts characters as the chat service does", () => {
  assert.equal(countChars("abc"), 3);
  assert.equal(countChars("😀é"), 2);
});

test("a viewer in an open room can send", () => {
  assert.equal(sendBlock(openRoom, NOW), null);
});

test("a ban blocks with no end", () => {
  assert.deepEqual(sendBlock({ ...openRoom, banned: true, timeoutUntil: NOW + 5000 }, NOW), {
    text: "You are banned from this channel.",
  });
});

test("a time-out says how long is left, then ends", () => {
  const room = { ...openRoom, timeoutUntil: NOW + 252_000 };
  assert.deepEqual(sendBlock(room, NOW), {
    text: "You are timed out for another 4m 12s.",
    leftMs: 252_000,
  });
  assert.equal(sendBlock(room, NOW + 252_000), null);
});

test("slow mode counts down to the next message", () => {
  const room = { ...openRoom, slowSeconds: 30, nextSendAt: NOW + 12_400 };
  assert.equal(sendBlock(room, NOW)?.text, "Slow mode: you can send again in 13s.");
  assert.equal(sendBlock(room, NOW + 12_400), null);
});

test("lists the room's rules", () => {
  assert.deepEqual(roomRules(openRoom), []);
  assert.deepEqual(roomRules({ ...openRoom, slowSeconds: 90, holdLinks: true }), [
    "Slow mode: one message every 1m 30s.",
    "Messages with links wait for a moderator.",
  ]);
  assert.deepEqual(roomRules({ ...openRoom, slowSeconds: 5, moderator: true }), [
    "Slow mode is on (5s); moderators skip it.",
  ]);
});

test("formats waits rounded up", () => {
  assert.equal(formatWait(1), "1s");
  assert.equal(formatWait(60_000), "1m");
  assert.equal(formatWait(3_600_000 + 300_000), "1h 5m");
  assert.equal(formatWait(14 * 86_400_000), "14d");
});

test("each refusal code gets its own message", () => {
  assert.equal(
    describeRefusal(429, "slow mode: one message every 2s; try again in 2s").text,
    "Slow mode: one message every 2s; try again in 2s.",
  );
  assert.match(describeRefusal(422, "your message contains a blocked term").text, /blocked word/);
  assert.equal(
    describeRefusal(423, "you are banned from this channel").text,
    "You are banned from this channel.",
  );
  assert.equal(describeRefusal(401, "sign in to send messages").text, "Sign in to send messages.");
  assert.equal(describeRefusal(0, "timeout").text, "Not sent: timeout");
});

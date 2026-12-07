import assert from "node:assert/strict";
import { test } from "node:test";
import { type Action, addMessage, describeAction, MAX_SHOWN, type Message } from "./moderation.ts";

const message = (id: string, at: number): Message => ({
  id,
  channel: "chat:a.hang",
  user_id: `u-${id}`,
  user: `user-${id}`,
  text: id,
  received_at_ms: at,
});

const ids = (list: Message[]) => list.map((m) => m.id);

test("messages sit in server receive order, whatever order they arrive in", () => {
  let shown: Message[] = [];
  for (const m of [message("b", 20), message("c", 30), message("a", 10)]) {
    shown = addMessage(shown, m);
  }
  assert.deepEqual(ids(shown), ["a", "b", "c"]);
});

test("a message already shown is not added again", () => {
  const shown = [message("a", 10)];
  assert.equal(addMessage(shown, message("a", 10)), shown);
});

test("the oldest messages drop off past the limit", () => {
  let shown: Message[] = [];
  for (let i = 0; i < MAX_SHOWN + 5; i++) shown = addMessage(shown, message(`m${i}`, i));
  assert.equal(shown.length, MAX_SHOWN);
  assert.equal(shown[0]?.id, "m5");
});

test("an action reads as who did what, and where", () => {
  const base = { channel: "chat:a.hang", at_ms: 0, moderator: "mod", seq: 1 };
  const line = (action: Partial<Action> & Pick<Action, "type">) =>
    describeAction({ ...base, ...action });
  assert.match(line({ type: "ban", user: "bob" }), /mod banned bob in chat:a\.hang$/);
  assert.match(line({ type: "delete" }), /deleted a message from someone in/);
  assert.match(line({ type: "slow", slow_seconds: 30 }), /set slow mode to 30 s in/);
  assert.match(line({ type: "slow" }), /turned slow mode off in/);
  assert.match(line({ type: "links", hold_links: true }), /held messages with links in/);
  assert.match(line({ type: "unban", user_id: "u1" }), /unbanned u1 in/);
});

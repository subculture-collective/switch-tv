import assert from "node:assert/strict";
import { test } from "node:test";
import { toggleHidden, withoutHidden } from "./hidden.ts";

const line = (id: string, userId: string, replyTo?: string) => ({
  id,
  userId,
  reply: replyTo ? { id: "x", user: replyTo, text: "" } : undefined,
});
const bob = { id: "u-bob", name: "Bob" };

test("nothing hidden shows the same lines", () => {
  const lines = [line("1", "u-ann")];
  assert.equal(withoutHidden(lines, []), lines);
});

test("a hidden user's lines and replies quoting them leave the log", () => {
  const lines = [
    line("1", "u-ann"),
    line("2", "u-bob"),
    line("3", "u-ann", "bob"),
    line("4", "u-cy", "ann"),
  ];
  assert.deepEqual(
    withoutHidden(lines, [bob]).map((shown) => shown.id),
    ["1", "4"],
  );
});

test("the list is by account: another user with the name of a hidden one stays", () => {
  assert.deepEqual(
    withoutHidden([line("1", "u-other")], [bob]).map((shown) => shown.id),
    ["1"],
  );
});

test("hiding twice undoes it", () => {
  const once = toggleHidden([], bob);
  assert.deepEqual(once, [bob]);
  assert.deepEqual(toggleHidden(once, bob), []);
  assert.deepEqual(toggleHidden(once, { id: "u-cy", name: "cy" }), [
    bob,
    { id: "u-cy", name: "cy" },
  ]);
});

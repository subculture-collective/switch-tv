import assert from "node:assert/strict";
import { test } from "node:test";
import { repliesTo, unquote } from "./replies.ts";

const reply = { id: "a", user: "alice", text: "hi" };

test("a reply to the viewer is theirs; guests have none", () => {
  assert.equal(repliesTo(reply, "alice"), true);
  assert.equal(repliesTo(reply, "bob"), false);
  assert.equal(repliesTo(undefined, "alice"), false);
  assert.equal(repliesTo({ ...reply, user: "" }, ""), false);
});

test("a deletion empties the quotes of that message only", () => {
  const lines: { id: string; reply?: typeof reply }[] = [
    { id: "b", reply },
    { id: "c" },
    { id: "d", reply: { ...reply, id: "z" } },
  ];
  const got = unquote(lines, new Set(["a"]));
  assert.deepEqual(got[0].reply, { id: "a", user: "alice", text: "" });
  assert.equal(got[1], lines[1]);
  assert.equal(got[2], lines[2]);
  assert.equal(unquote(got, new Set(["a"])), got);
  assert.equal(unquote(lines, new Set(["b"])), lines);
});

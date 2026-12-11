import assert from "node:assert/strict";
import { test } from "node:test";
import { unquote } from "./replies.ts";

const reply = { id: "a", user: "alice", text: "hi" };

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

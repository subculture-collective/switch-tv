import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionsViewer } from "./attention.ts";

const says = (text: string, user = "bob") => ({ user, text });

test("a mention of the viewer counts, in any letter case", () => {
  for (const text of ["@Alice hi", "hi @alice!", "(@ALICE)", "@bob @alice"]) {
    assert.equal(mentionsViewer(says(text), "Alice"), true, text);
  }
});

test("only a whole name after a word boundary counts", () => {
  for (const text of ["alice", "@alice_2", "@alicea", "mail me@alice.example", "@@alice"]) {
    assert.equal(mentionsViewer(says(text), "alice"), false, text);
  }
});

test("a link that holds the name is not a mention", () => {
  assert.equal(mentionsViewer(says("https://social.example/@alice"), "alice"), false);
});

test("a reply to the viewer counts", () => {
  const reply = { id: "a", user: "Alice", text: "hi" };
  const line = { ...says("yes"), reply };
  assert.equal(mentionsViewer(line, "alice"), true);
  assert.equal(mentionsViewer(line, "carol"), false);
  assert.equal(mentionsViewer(line, null), false);
  assert.equal(mentionsViewer({ ...line, user: "alice" }, "alice"), false);
});

test("guests and the viewer's own messages are not highlighted", () => {
  assert.equal(mentionsViewer(says("@alice"), null), false);
  assert.equal(mentionsViewer(says("I am @alice", "Alice"), "alice"), false);
});

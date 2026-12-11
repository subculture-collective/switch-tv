import assert from "node:assert/strict";
import { test } from "node:test";
import { isHighlighted } from "./attention.ts";

const says = (text: string, user = "bob") => ({ user, text });

test("a mention of the viewer counts, in any letter case", () => {
  for (const text of ["@Alice hi", "hi @alice!", "(@ALICE)", "@bob @alice"]) {
    assert.equal(isHighlighted(says(text), "Alice"), true, text);
  }
});

test("only a whole name after a word boundary counts", () => {
  for (const text of ["alice", "@alice_2", "@alicea", "mail me@alice.example", "@@alice"]) {
    assert.equal(isHighlighted(says(text), "alice"), false, text);
  }
});

test("a link that holds the name is not a mention", () => {
  assert.equal(isHighlighted(says("https://social.example/@alice"), "alice"), false);
});

test("a reply to the viewer counts", () => {
  const reply = { id: "a", user: "Alice", text: "hi" };
  const line = { ...says("yes"), reply };
  assert.equal(isHighlighted(line, "alice"), true);
  assert.equal(isHighlighted(line, "carol"), false);
  assert.equal(isHighlighted(line, null), false);
  assert.equal(isHighlighted({ ...line, user: "alice" }, "alice"), false);
});

test("guests are not mentioned, and the viewer's own messages are not highlighted", () => {
  assert.equal(isHighlighted(says("@alice"), null), false);
  assert.equal(isHighlighted(says("I am @alice", "Alice"), "alice"), false);
  assert.equal(isHighlighted(says("zaal", "Alice"), "alice", ["zaal"]), false);
});

test("a highlight word counts as a whole word, in any letter case, for guests too", () => {
  const words = ["Zaal", "new year", "c++"];
  for (const text of ["zaal!", "so ZAAL is", "happy New Year all", "I like c++ a lot"]) {
    assert.equal(isHighlighted(says(text), "alice", words), true, text);
    assert.equal(isHighlighted(says(text), null, words), true, text);
  }
  for (const text of ["zaals", "_zaal", "new years", "c+", "nothing here"]) {
    assert.equal(isHighlighted(says(text), "alice", words), false, text);
  }
  assert.equal(isHighlighted(says("zaal"), "alice", []), false);
});

test("a word is matched as text, not as a pattern", () => {
  assert.equal(isHighlighted(says("abc"), "alice", ["a.c", "(", "["]), false);
  assert.equal(isHighlighted(says("a.c"), "alice", ["a.c"]), true);
});

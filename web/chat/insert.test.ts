import assert from "node:assert/strict";
import { test } from "node:test";
import { insertAt } from "./insert.ts";

test("an emoji goes in at the cursor", () => {
  assert.deepEqual(insertAt("hello world", 5, 5, "🔥"), { text: "hello🔥 world", caret: 7 });
});

test("a selection is replaced", () => {
  assert.deepEqual(insertAt("hello world", 6, 11, "🔥"), { text: "hello 🔥", caret: 8 });
});

test("an emote's code stays a word of its own", () => {
  const spacing = { lead: true, trail: true };
  assert.deepEqual(insertAt("hi", 2, 2, "Kappa", spacing), { text: "hi Kappa ", caret: 9 });
  assert.deepEqual(insertAt("hi ", 3, 3, "Kappa", spacing), { text: "hi Kappa ", caret: 9 });
  assert.deepEqual(insertAt("", 0, 0, "Kappa", spacing), { text: "Kappa ", caret: 6 });
  assert.deepEqual(insertAt("a b", 1, 1, "Kappa", spacing), { text: "a Kappa b", caret: 7 });
});

test("no space is added where one already is", () => {
  assert.deepEqual(insertAt("a  b", 2, 2, "Kappa", { lead: true, trail: true }), {
    text: "a Kappa b",
    caret: 7,
  });
});

test("the trailing space goes first when the text would pass the limit", () => {
  const text = "x".repeat(494);
  assert.deepEqual(insertAt(text, 494, 494, "Kappa", { lead: true, trail: true }, 500), {
    text: `${text} Kappa`,
    caret: 500,
  });
});

test("nothing is inserted that does not fit", () => {
  assert.equal(insertAt("x".repeat(499), 499, 499, "🔥🔥", {}, 500), null);
  assert.equal(insertAt("x".repeat(497), 497, 497, "Kappa", { lead: true }, 500), null);
});

test("characters are counted as the chat service does", () => {
  // 499 code points; one emoji is one character, though two UTF-16 units.
  assert.notEqual(insertAt("x".repeat(499), 499, 499, "🔥", {}, 500), null);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultSettings,
  MAX_WORD_LENGTH,
  MAX_WORDS,
  parseSettings,
  parseWords,
} from "./settings.ts";

test("nothing saved, or something that is not ours, gives the defaults", () => {
  for (const raw of [null, "", "nope", "null", "7", '"x"', "[]"]) {
    assert.deepEqual(parseSettings(raw), defaultSettings, String(raw));
  }
});

test("saved settings are read back, and wrong kinds fall back one by one", () => {
  const saved = {
    textSize: "large",
    timestamps: false,
    compact: true,
    striped: "yes",
    colors: false,
    words: ["Zaal", 7, "zaal", " stream "],
    hidden: [{ id: "u1", name: "bob" }, { id: 2 }, null, { id: "u3", name: "cy" }],
  };
  assert.deepEqual(parseSettings(JSON.stringify(saved)), {
    textSize: "large",
    timestamps: false,
    compact: true,
    striped: false,
    colors: false,
    words: ["Zaal", "stream"],
    hidden: [
      { id: "u1", name: "bob" },
      { id: "u3", name: "cy" },
    ],
  });
  assert.equal(parseSettings('{"textSize":"huge"}').textSize, "medium");
});

test("words are split on commas and lines, trimmed, and each kept once", () => {
  assert.deepEqual(parseWords("Hello, world\n  HELLO ,, new year "), [
    "Hello",
    "world",
    "new year",
  ]);
  assert.deepEqual(parseWords(" , \n"), []);
});

test("the number and length of words are capped", () => {
  const many = Array.from({ length: MAX_WORDS + 5 }, (_, n) => `w${n}`).join(",");
  assert.equal(parseWords(many).length, MAX_WORDS);
  assert.equal(parseWords("x".repeat(MAX_WORD_LENGTH + 10))[0].length, MAX_WORD_LENGTH);
});

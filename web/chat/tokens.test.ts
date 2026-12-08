import assert from "node:assert/strict";
import { test } from "node:test";
import { type Token, tokenize } from "./tokens.ts";

const joined = (tokens: Token[]) => tokens.map((token) => token.text).join("");

test("plain text is one text token", () => {
  assert.deepEqual(tokenize("hello there"), [{ kind: "text", text: "hello there" }]);
});

test("finds links and keeps the text around them", () => {
  const tokens = tokenize("see https://zaal.subcult.tv/docs/ now");
  assert.deepEqual(tokens, [
    { kind: "text", text: "see " },
    { kind: "link", text: "https://zaal.subcult.tv/docs/", href: "https://zaal.subcult.tv/docs/" },
    { kind: "text", text: " now" },
  ]);
});

test("drops sentence punctuation after a link but keeps a matched bracket", () => {
  assert.equal(tokenize("look: http://a.example/x.")[1].text, "http://a.example/x");
  assert.equal(
    tokenize("(https://en.wikipedia.org/wiki/Zaal_(film))")[1].text,
    "https://en.wikipedia.org/wiki/Zaal_(film)",
  );
});

test("only http and https become links", () => {
  for (const text of ["javascript:alert(1)", "ftp://a.example/", "data:text/html,hi"]) {
    assert.deepEqual(tokenize(text), [{ kind: "text", text }]);
  }
});

test("finds mentions but not email addresses", () => {
  assert.deepEqual(tokenize("hi @Patrick_eff!"), [
    { kind: "text", text: "hi " },
    { kind: "mention", text: "@Patrick_eff", name: "Patrick_eff" },
    { kind: "text", text: "!" },
  ]);
  assert.deepEqual(tokenize("mail me@example.com"), [
    { kind: "text", text: "mail me@example.com" },
  ]);
});

test("markup stays text", () => {
  const text = '<img src=x onerror="alert(1)">';
  assert.deepEqual(tokenize(text), [{ kind: "text", text }]);
});

test("joining the tokens gives back the text", () => {
  for (const text of ["a https://x.example/(b) c.", "@a@b @c", "", "  https://x.example  "]) {
    assert.equal(joined(tokenize(text)), text);
  }
});

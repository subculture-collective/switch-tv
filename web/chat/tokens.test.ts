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

test("turns known shortcodes into emoji and leaves the rest", () => {
  const emoji = new Map([
    ["fire", "🔥"],
    ["+1", "👍"],
  ]);
  assert.deepEqual(tokenize("so :Fire:!", { emoji }), [
    { kind: "text", text: "so " },
    { kind: "emoji", text: ":Fire:", emoji: "🔥" },
    { kind: "text", text: "!" },
  ]);
  const kinds = (text: string) => tokenize(text, { emoji }).map((token) => token.kind);
  assert.deepEqual(kinds(":fire::+1:"), ["emoji", "emoji"]);
  // The colon between them is used up by the first.
  assert.deepEqual(kinds(":fire:fire:"), ["emoji", "text"]);
  assert.deepEqual(kinds(":nope:fire:"), ["text", "emoji"]);
  for (const text of [":nope:", "12:30:45", ":fire", ": fire :"]) {
    assert.deepEqual(tokenize(text, { emoji }), [{ kind: "text", text }]);
  }
  // Without the catalogue a shortcode is text.
  assert.deepEqual(tokenize(":fire:"), [{ kind: "text", text: ":fire:" }]);
});

test("colons around a word do not hide a link", () => {
  const link = "https://a.example/:fire:";
  assert.equal(
    tokenize(`re:${link}`, { emoji: new Map([["fire", "🔥"]]) })[1].text,
    link.slice(0, -1),
  );
});

test("a whole word that is one of the channel's emotes becomes the emote", () => {
  const kappa = { code: "Kappa", url: "/api/emotes/alice/Kappa-0.png", width: 28, height: 28 };
  const emotes = new Map([["Kappa", kappa]]);
  assert.deepEqual(tokenize("(Kappa) Kappa!", { emotes }), [
    { kind: "text", text: "(" },
    { kind: "emote", text: "Kappa", emote: kappa },
    { kind: "text", text: ") " },
    { kind: "emote", text: "Kappa", emote: kappa },
    { kind: "text", text: "!" },
  ]);
  const others = [
    "Kappa123",
    "xKappa",
    "Kappa_",
    "éKappa",
    "kappa",
    "@Kappa",
    ":Kappa:",
    "https://a.example/Kappa",
  ];
  for (const text of others) {
    assert.equal(
      tokenize(text, { emotes }).some((token) => token.kind === "emote"),
      false,
      text,
    );
  }
  assert.equal(tokenize("seehttps://a.example/", { emotes })[1].kind, "link");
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

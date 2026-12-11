import assert from "node:assert/strict";
import { test } from "node:test";
import type { Emote } from "../src/emotes.ts";
import { completionSpacing, recentChatters, suggest, triggerAt } from "./complete.ts";
import { groups } from "./emoji-data.ts";
import { insertAt } from "./insert.ts";

const emote = (code: string): Emote => ({
  code,
  url: `/api/emotes/${code}`,
  width: 28,
  height: 28,
});
const emotes = new Map(["Kappa", "KappaPride", "LUL", "pepeKappa"].map((c) => [c, emote(c)]));

/** The trigger for text typed up to a `|` that stands for the cursor. */
function at(typed: string) {
  const caret = typed.indexOf("|");
  const text = typed.replace("|", "");
  return triggerAt(text, caret < 0 ? text.length : caret);
}

test("@ and letters ask for a name, and so does @ alone", () => {
  assert.deepEqual(at("hi @bo"), { kind: "name", query: "bo", start: 3, end: 6 });
  assert.deepEqual(at("@"), { kind: "name", query: "", start: 0, end: 1 });
  assert.deepEqual(at("(@Bé_1"), { kind: "name", query: "Bé_1", start: 1, end: 6 });
});

test("an email address or a doubled @ asks for nothing", () => {
  assert.equal(at("me@host"), null);
  assert.equal(at("@@bo"), null);
});

test(": and two characters ask for an emoji", () => {
  assert.deepEqual(at("so :fi"), { kind: "emoji", query: "fi", start: 3, end: 6 });
  assert.deepEqual(at("(:+1"), { kind: "emoji", query: "+1", start: 1, end: 4 });
  for (const text of [":f", ":)", "at 10:30", "https://x", "http:ab", ":fire: ", "::ab"]) {
    assert.equal(at(text), null, text);
  }
});

test("a bare word of two letters or more asks for an emote, after a space only", () => {
  assert.deepEqual(at("go Ka"), { kind: "emote", query: "Ka", start: 3, end: 5 });
  assert.deepEqual(at("Kap"), { kind: "emote", query: "Kap", start: 0, end: 3 });
  for (const text of ["K", "go K", "e.g.ka", "a/Ka", "x_ka", "", "hi "]) {
    assert.equal(at(text), null, text);
  }
});

test("nothing is asked inside a word", () => {
  assert.equal(at("@b|o"), null);
  assert.equal(at("Ka|ppa"), null);
  assert.deepEqual(at("@bo| there"), { kind: "name", query: "bo", start: 0, end: 3 });
});

test("chatters come latest first, once each, without the viewer", () => {
  const lines = ["ann", "bob", "Ann", "me", "cy", "bob"].map((user) => ({ user }));
  assert.deepEqual(recentChatters(lines, "ME"), ["bob", "cy", "Ann"]);
  assert.deepEqual(recentChatters(lines, null, 2), ["bob", "cy"]);
});

test("names match by prefix in any letter case, keeping the order given", () => {
  const trigger = { kind: "name", query: "b", start: 0, end: 2 } as const;
  const found = suggest(trigger, { chatters: ["cy", "Bob", "bea", "abe"] });
  assert.deepEqual(
    found.map((item) => item.insert),
    ["@Bob", "@bea"],
  );
  assert.equal(suggest({ ...trigger, query: "" }, { chatters: ["cy", "Bob"] }).length, 2);
});

test("emoji are found by shortcode, name and keyword, and nothing before the catalogue", () => {
  const trigger = { kind: "emoji", query: "fire", start: 0, end: 5 } as const;
  const [first, ...rest] = suggest(trigger, { chatters: [], emoji: groups });
  assert.deepEqual(first, { insert: "🔥", label: "🔥", hint: ":fire:" });
  assert.ok(rest.length < 6);
  assert.deepEqual(suggest(trigger, { chatters: [] }), []);
});

test("a bare word suggests emotes that start with it, not ones that hold it", () => {
  const trigger = { kind: "emote", query: "kap", start: 0, end: 3 } as const;
  const found = suggest(trigger, { chatters: [], emotes });
  assert.deepEqual(
    found.map((item) => item.insert),
    ["Kappa", "KappaPride"],
  );
  assert.equal(found[0].emote?.code, "Kappa");
  assert.deepEqual(suggest({ ...trigger, query: "zz" }, { chatters: [], emotes }), []);
});

test("a completion replaces the word and leaves a space, within the limit", () => {
  const text = "hi @bo and more";
  const done = insertAt(text, 3, 6, "@bob", completionSpacing);
  assert.deepEqual(done, { text: "hi @bob and more", caret: 7 });
  assert.deepEqual(insertAt("hi @bo", 3, 6, "@bob", completionSpacing), {
    text: "hi @bob ",
    caret: 8,
  });
  const full = `${"x".repeat(495)} @bo`;
  assert.equal(insertAt(full, 496, 499, "@bobby", completionSpacing), null);
});

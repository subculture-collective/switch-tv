import assert from "node:assert/strict";
import { test } from "node:test";
import type { Emote } from "../src/emotes.ts";
import { groups } from "./emoji-data.ts";
import { rank, searchEmoji, searchEmotes } from "./search.ts";

const all = groups.flatMap((group) => group.emoji);
const emote = (code: string): Emote => ({
  code,
  url: `/api/emotes/${code}`,
  width: 28,
  height: 28,
});
const emotes = ["Kappa", "KappaPride", "PogChamp", "LUL", "pepeKappa"].map(emote);

test("a whole code beats the start of one, which beats a keyword, which beats the middle", () => {
  const score = (query: string, codes: string[], words: string[] = []) =>
    rank(query, codes, words) ?? Number.NaN;
  assert.ok(score("fire", ["fire"]) < score("fir", ["fire"]));
  assert.ok(score("fir", ["fire"]) < score("fir", ["x"], ["fireworks"]));
  assert.ok(score("fir", ["x"], ["fireworks"]) < score("ire", ["fire"]));
  assert.equal(rank("zzz", ["fire"], ["flame"]), undefined);
  assert.equal(rank("  ", ["fire"], []), undefined);
});

test("every term of the query has to match", () => {
  assert.notEqual(rank("grinning face", ["grinning_face"], ["happy"]), undefined);
  assert.equal(rank("grinning dog", ["grinning_face"], ["happy"]), undefined);
});

test("emotes match by code in any letter case, best first", () => {
  assert.deepEqual(
    searchEmotes("kappa", emotes).map((found) => found.code),
    ["Kappa", "KappaPride", "pepeKappa"],
  );
  assert.deepEqual(searchEmotes("kap", emotes, 2).length, 2);
  assert.deepEqual(searchEmotes("nothing", emotes), []);
});

test("emoji match by shortcode, name and keyword", () => {
  assert.equal(searchEmoji("fire", all, 1)[0][0], "🔥");
  assert.ok(searchEmoji("rolling on the floor", all).some(([emoji]) => emoji === "🤣"));
  // A CLDR keyword the name does not hold.
  assert.ok(searchEmoji("lol", all).some(([emoji]) => emoji === "😂"));
  assert.deepEqual(searchEmoji("qqqqqq", all), []);
});

test("the whole shortcode comes first, then shorter codes before longer ones", () => {
  assert.equal(searchEmoji("smile", all, 3)[0][2][0], "smile");
  // 🤗 has "hugs" among its codes but also "smiling_face_with_open_hands".
  const found = searchEmoji("smi", all, 4).map(([, , codes]) => codes[0]);
  assert.deepEqual(found.slice(0, 2), ["smile", "smirk"]);
  assert.ok(!found.includes("hugs"));
});

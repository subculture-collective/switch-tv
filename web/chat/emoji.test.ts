import assert from "node:assert/strict";
import { test } from "node:test";
import { emojiByShortcode, emojiGroups, hasShortcode, subscribeEmoji } from "./emoji.ts";
import { groups } from "./emoji-data.ts";

test("subscribing fetches the catalogue and then tells the subscriber", async () => {
  assert.equal(emojiByShortcode(), undefined);
  assert.equal(emojiGroups(), undefined);
  await new Promise<void>((resolve) => subscribeEmoji(resolve));
  const emoji = emojiByShortcode();
  assert.equal(emoji?.get("fire"), "🔥");
  assert.equal(emoji?.get("+1"), "👍");
  assert.equal(emoji?.get("face_with_tears_of_joy"), "😂");
  assert.equal(emojiGroups()?.[0].name, "Smileys & Emotion");
});

test("every emoji has a name and a shortcode of its own", () => {
  const all = groups.flatMap((group) => group.emoji);
  const codes = all.flatMap(([, , shortcodes]) => shortcodes);
  assert.ok(all.length > 1800);
  assert.ok(all.every(([, name, shortcodes]) => name && shortcodes.length > 0));
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.every((code) => /^[a-z0-9_+-]+$/.test(code)));
});

test("only text with two colons around a word may hold a shortcode", () => {
  assert.equal(hasShortcode("so :fire: now"), true);
  for (const text of ["note: this", "https://zaal.subcult.tv/", ":) :("]) {
    assert.equal(hasShortcode(text), false, text);
  }
});

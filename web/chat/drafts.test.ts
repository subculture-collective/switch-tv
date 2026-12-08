import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadDraft,
  loadSent,
  RECALL_SIZE,
  rememberSent,
  type Store,
  saveDraft,
  step,
} from "./drafts.ts";

function memory(): Store {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

test("keeps a draft per channel and clears it when empty", () => {
  const store = memory();
  saveDraft(store, "chat:a.hang", "half a thought");
  saveDraft(store, "chat:b.hang", "other");
  assert.equal(loadDraft(store, "chat:a.hang"), "half a thought");
  assert.equal(loadDraft(store, "chat:b.hang"), "other");
  saveDraft(store, "chat:a.hang", "");
  assert.equal(loadDraft(store, "chat:a.hang"), "");
});

test("forgets quietly when storage refuses", () => {
  const refusing: Store = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  saveDraft(refusing, "chat:a.hang", "x");
  assert.equal(loadDraft(refusing, "chat:a.hang"), "");
  assert.deepEqual(rememberSent(refusing, "x"), ["x"]);
  assert.equal(loadDraft(undefined, "chat:a.hang"), "");
});

test("remembers the last 20 sent messages without repeating the newest", () => {
  const store = memory();
  for (let i = 0; i < 25; i++) rememberSent(store, `m${i}`);
  rememberSent(store, "m24");
  const sent = loadSent(store);
  assert.equal(sent.length, RECALL_SIZE);
  assert.equal(sent[0], "m5");
  assert.equal(sent.at(-1), "m24");
});

test("Up in an empty box walks back through sent messages, and Down returns", () => {
  const sent = ["one", "two", "three"];
  let place = step(sent, null, "", "up");
  assert.deepEqual(place, { at: 2, text: "three" });
  place = step(sent, 2, "three", "up");
  assert.deepEqual(place, { at: 1, text: "two" });
  place = step(sent, 1, "two", "up");
  assert.deepEqual(place, { at: 0, text: "one" });
  assert.equal(step(sent, 0, "one", "up"), null);
  assert.deepEqual(step(sent, 0, "one", "down"), { at: 1, text: "two" });
  assert.deepEqual(step(sent, 2, "three", "down"), { at: null, text: "" });
});

test("Up and Down leave typed text alone", () => {
  const sent = ["one", "two"];
  assert.equal(step(sent, null, "typing", "up"), null);
  assert.equal(step(sent, 1, "two, edited", "up"), null);
  assert.equal(step(sent, null, "", "down"), null);
  assert.equal(step([], null, "", "up"), null);
});

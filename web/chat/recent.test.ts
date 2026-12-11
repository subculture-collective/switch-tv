import assert from "node:assert/strict";
import { test } from "node:test";
import type { Store } from "./drafts.ts";
import { loadRecent, RECENT_SIZE, rememberPick } from "./recent.ts";

function memory(): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

test("nothing is recent in an empty or missing store", () => {
  assert.deepEqual(loadRecent(memory()), []);
  assert.deepEqual(loadRecent(undefined), []);
});

test("the newest pick is first and a repeat moves up instead of twice", () => {
  const store = memory();
  rememberPick(store, { kind: "emoji", value: "🔥" });
  rememberPick(store, { kind: "emote", value: "Kappa" });
  rememberPick(store, { kind: "emoji", value: "🔥" });
  assert.deepEqual(loadRecent(store), [
    { kind: "emoji", value: "🔥" },
    { kind: "emote", value: "Kappa" },
  ]);
});

test("the last 24 are kept", () => {
  const store = memory();
  for (let i = 0; i < RECENT_SIZE + 5; i++) rememberPick(store, { kind: "emote", value: `e${i}` });
  const kept = loadRecent(store);
  assert.equal(RECENT_SIZE, 24);
  assert.equal(kept.length, 24);
  assert.equal(kept[0].value, "e28");
  assert.equal(kept[23].value, "e5");
});

test("damaged or refused storage gives an empty list and does not throw", () => {
  const store = memory();
  store.data.set("zaal-chat-recent", "{not json");
  assert.deepEqual(loadRecent(store), []);
  store.data.set("zaal-chat-recent", JSON.stringify([{ kind: "x", value: 1 }, 5, null]));
  assert.deepEqual(loadRecent(store), []);
  const refusing: Store = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
    removeItem: () => {},
  };
  assert.deepEqual(rememberPick(refusing, { kind: "emoji", value: "🔥" }), [
    { kind: "emoji", value: "🔥" },
  ]);
});

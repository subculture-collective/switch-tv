import assert from "node:assert/strict";
import { test } from "node:test";
import { allowsMature, confirmMature, matureConfirmed } from "./mature.ts";

function memory(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  } as Storage;
}

test("a confirmation is remembered for its channel only", () => {
  const storage = memory();
  assert.equal(matureConfirmed("alice", storage), false);
  confirmMature("alice", storage);
  assert.equal(matureConfirmed("alice", storage), true);
  assert.equal(matureConfirmed("bob", storage), false);
});

test("missing or throwing storage means not confirmed", () => {
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  };
  confirmMature("alice", broken);
  assert.equal(matureConfirmed("alice", broken), false);
});

test("only the show preference skips the question", () => {
  const saved = (value: string) => ({ getItem: () => value });
  assert.equal(allowsMature(saved("null")), false);
  assert.equal(allowsMature(saved('"ask"')), false);
  assert.equal(allowsMature(saved('"hide"')), false);
  assert.equal(allowsMature(saved('"show"')), true);
});

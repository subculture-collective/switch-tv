import assert from "node:assert/strict";
import { test } from "node:test";
import { type Card, cardIdentity, lookupCard } from "./card.ts";

const card: Card = {
  user_id: "u1",
  messages: [{ id: "m1", text: "hi", received_at_ms: 1, color: "teal", badges: ["moderator"] }],
};

test("a row's account is asked for by ID, a mention's by name", async () => {
  const calls: unknown[] = [];
  const rpc = async (method: string, data: unknown) => {
    calls.push([method, data]);
    return { data: card };
  };
  assert.equal(await lookupCard(rpc, "chat:a", { name: "ann", userId: "u1" }), card);
  await lookupCard(rpc, "chat:a", { name: "Ann" });
  assert.deepEqual(calls, [
    ["chat:card", { channel: "chat:a", user_id: "u1" }],
    ["chat:card", { channel: "chat:a", name: "Ann" }],
  ]);
});

test("the heading takes what the row knew, then what the service found", () => {
  assert.deepEqual(cardIdentity({ name: "ann", userId: "u9", color: "red", badges: [] }, card), {
    userId: "u9",
    color: "red",
    badges: [],
  });
  assert.deepEqual(cardIdentity({ name: "ann" }, card), {
    userId: "u1",
    color: "teal",
    badges: ["moderator"],
  });
  assert.deepEqual(cardIdentity({ name: "ann" }, null), {
    userId: "",
    color: undefined,
    badges: [],
  });
});

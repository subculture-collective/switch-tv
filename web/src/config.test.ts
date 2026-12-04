import assert from "node:assert/strict";
import { test } from "node:test";
import { watchConfig } from "./config.ts";

test("defaults to the make dev relay and broadcast", () => {
  assert.deepEqual(watchConfig({}), {
    relayUrl: "http://127.0.0.1:4480",
    broadcast: "test.hang",
  });
});

test("takes the relay and broadcast from the environment", () => {
  assert.deepEqual(
    watchConfig({ VITE_RELAY_URL: "http://127.0.0.1:9000", VITE_BROADCAST: "a.hang" }),
    { relayUrl: "http://127.0.0.1:9000", broadcast: "a.hang" },
  );
});

test("takes the broadcast from the page's query string first", () => {
  assert.equal(watchConfig({ VITE_BROADCAST: "a.hang" }, "?broadcast=b.hang").broadcast, "b.hang");
  assert.equal(watchConfig({ VITE_BROADCAST: "a.hang" }, "?broadcast=").broadcast, "a.hang");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { chatConfig, watchConfig } from "./config.ts";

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

test("fetches relay tokens from the session endpoint when one is set", () => {
  assert.deepEqual(
    watchConfig({ VITE_RELAY_URL: "http://127.0.0.1:9000", VITE_SESSION_URL: "/api/session" }),
    { sessionUrl: "/api/session", broadcast: "test.hang" },
  );
});

test("takes the broadcast from the page's query string first", () => {
  assert.equal(watchConfig({ VITE_BROADCAST: "a.hang" }, "?broadcast=b.hang").broadcast, "b.hang");
  assert.equal(watchConfig({ VITE_BROADCAST: "a.hang" }, "?broadcast=").broadcast, "a.hang");
});

test("chats in the broadcast's channel on the make chat gateway", () => {
  assert.deepEqual(chatConfig({}, ""), {
    gatewayUrl: "ws://127.0.0.1:4487/connection/websocket",
    channel: "chat:test.hang",
  });
  assert.deepEqual(chatConfig({ VITE_CHAT_URL: "ws://127.0.0.1:9/ws" }, "?broadcast=b.hang"), {
    gatewayUrl: "ws://127.0.0.1:9/ws",
    channel: "chat:b.hang",
  });
});

test("a transcoded ladder chats in its stream's channel", () => {
  assert.equal(chatConfig({}, "?broadcast=live.hang/transcode.hang").channel, "chat:live.hang");
});

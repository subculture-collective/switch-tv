import assert from "node:assert/strict";
import { test } from "node:test";
import { loadEmotes } from "./emotes.ts";

const wave = { code: "Wave", url: "/api/emotes/alice/Wave-0.png", width: 32, height: 32 };

test("reads the emotes of the channel the chat belongs to, by code", async () => {
  const asked: string[] = [];
  const emotes = await loadEmotes("chat:alice.hang", async (path) => {
    asked.push(path);
    return Response.json({ emotes: [wave] });
  });
  assert.deepEqual(asked, ["/api/channels/alice/emotes"]);
  assert.deepEqual([...emotes], [["Wave", wave]]);
});

test("a chat with no streamer's channel has no emotes", async () => {
  const missing = async () => Response.json({ error: "no such channel" }, { status: 404 });
  assert.equal((await loadEmotes("chat:nobody.hang", missing)).size, 0);
  const never = async () => assert.fail("asked");
  assert.equal((await loadEmotes("chat:test-1.hang", never)).size, 0);
});

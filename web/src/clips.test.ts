import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createClip } from "./clips.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("createClip posts JSON and returns the clip", async () => {
  let sent: RequestInit | undefined;
  globalThis.fetch = async (_url, init) => {
    sent = init;
    return Response.json(
      { id: "abcdefghijkl", page: "/clip.html?id=abcdefghijkl" },
      { status: 201 },
    );
  };
  const clip = await createClip({ broadcast: "alice.hang", duration_ms: 30_000 });
  assert.equal(clip.page, "/clip.html?id=abcdefghijkl");
  assert.equal(sent?.method, "POST");
  assert.deepEqual(JSON.parse(String(sent?.body)), {
    broadcast: "alice.hang",
    duration_ms: 30_000,
  });
});

test("createClip throws controld's reason", async () => {
  globalThis.fetch = async () => Response.json({ error: "sign in first" }, { status: 401 });
  await assert.rejects(
    createClip({ broadcast: "alice.hang", duration_ms: 30_000 }),
    /sign in first/,
  );
});

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clipTitle, createClip, renameClip } from "./clips.ts";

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

test("renameClip patches the title and reports the server's refusal", async () => {
  let sent: { url: unknown; init?: RequestInit } | undefined;
  globalThis.fetch = async (url, init) => {
    sent = { url, init };
    return Response.json({ id: "abcdefghijkl", title: "The save" });
  };
  const clip = await renameClip("abcdefghijkl", "The save");
  assert.equal(clip.title, "The save");
  assert.equal(sent?.url, "/api/clips/abcdefghijkl");
  assert.equal(sent?.init?.method, "PATCH");
  assert.deepEqual(JSON.parse(String(sent?.init?.body)), { title: "The save" });

  globalThis.fetch = async () =>
    Response.json({ error: "a clip can be renamed only within 24 hours" }, { status: 403 });
  await assert.rejects(renameClip("abcdefghijkl", "x"), /within 24 hours/);
});

test("clipTitle falls back to who made the clip", () => {
  assert.equal(clipTitle({ by: "ann" }), "Clip by ann");
  assert.equal(clipTitle({ by: "ann", title: "The save" }), "The save");
});

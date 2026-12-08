import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { describeTarget, reasonLabel, sendReport, targetPage } from "./reports.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("sendReport posts the target, reason and note", async () => {
  let sent: RequestInit | undefined;
  globalThis.fetch = async (_url, init) => {
    sent = init;
    return Response.json({ status: "received" }, { status: 202 });
  };
  await sendReport({ type: "channel", id: "alice" }, "spam", "ads");
  assert.equal(sent?.method, "POST");
  assert.deepEqual(JSON.parse(String(sent?.body)), {
    target_type: "channel",
    target_id: "alice",
    reason: "spam",
    note: "ads",
  });
});

test("sendReport throws controld's reason", async () => {
  globalThis.fetch = async () => Response.json({ error: "sign in first" }, { status: 401 });
  await assert.rejects(sendReport({ type: "channel", id: "alice" }, "spam", ""), /sign in first/);
});

test("reports are worded for the list", () => {
  assert.equal(reasonLabel("self_harm"), "Self-harm");
  assert.equal(reasonLabel("new_reason"), "new_reason");
  assert.equal(
    describeTarget({ target_type: "broadcast", target_id: "alice.hang/20260101T120000Z" }),
    "broadcast alice.hang, 20260101T120000Z",
  );
});

test("a report of a clip links to the clip's page", () => {
  assert.equal(
    describeTarget({ target_type: "clip", target_id: "abcdefghijkl" }),
    "clip abcdefghijkl",
  );
  assert.equal(
    targetPage({ target_type: "clip", target_id: "abcdefghijkl" }),
    "/clip.html?id=abcdefghijkl",
  );
  assert.equal(targetPage({ target_type: "channel", target_id: "alice" }), undefined);
});

test("sendReport names a clip as the target", async () => {
  let sent: RequestInit | undefined;
  globalThis.fetch = async (_url, init) => {
    sent = init;
    return Response.json({ status: "received" }, { status: 202 });
  };
  await sendReport({ type: "clip", id: "abcdefghijkl" }, "spam", "");
  assert.deepEqual(JSON.parse(String(sent?.body)), {
    target_type: "clip",
    target_id: "abcdefghijkl",
    reason: "spam",
    note: "",
  });
});

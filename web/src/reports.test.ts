import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { describeTarget, reasonLabel, sendReport } from "./reports.ts";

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

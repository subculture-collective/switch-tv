import assert from "node:assert/strict";
import { test } from "node:test";
import { startHeartbeat } from "./heartbeat.ts";

// Lets the heartbeat's awaits finish.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("reports while watching, as often as the control plane asks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: { viewer: string; broadcast: string }[] = [];
  let reply: () => Response = () => Response.json({ interval_ms: 5000 });
  t.mock.method(globalThis, "fetch", async (_path: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return reply();
  });
  let watching = true;
  const after = async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle();
  };

  startHeartbeat({ broadcast: "alice.hang", watching: () => watching });
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.broadcast, "alice.hang");
  assert.match(sent[0]?.viewer ?? "", /^[0-9a-f]{32}$/);

  await after(4999);
  assert.equal(sent.length, 1);
  await after(1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.viewer, sent[0]?.viewer);

  watching = false;
  await after(5000);
  assert.equal(sent.length, 2);

  // A failed heartbeat keeps the interval and does not stop the next one.
  watching = true;
  reply = () => new Response("bad gateway", { status: 502 });
  await after(5000);
  await after(5000);
  assert.equal(sent.length, 4);
});

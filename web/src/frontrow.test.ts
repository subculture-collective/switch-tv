import assert from "node:assert/strict";
import { test } from "node:test";
import { frontRowSeats } from "./frontrow.ts";

/** Answers fetches from `replies` by method and path, and records them. */
function fakeFetch(replies: Record<string, () => Response>) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const call = `${init?.method ?? "GET"} ${input}`;
    calls.push(call);
    const reply = replies[call] ?? replies[call.replace(/\?.*/, "")];
    if (!reply) throw new Error(`unexpected ${call}`);
    return reply();
  }) as typeof fetch;
  return calls;
}

const json = (status: number, body: unknown) => () => Response.json(body, { status });
const seat = { url: "wss://stage.example", token: "t", seat: "S1", renew_in: 10 };

test("offers the front row only while the room is live with a seat free", async () => {
  for (const [state, want] of [
    [{ live: true, seats: 5, free: 1 }, true],
    [{ live: true, seats: 5, free: 0 }, false],
    [{ live: false, seats: 5, free: 5 }, false],
  ] as const) {
    fakeFetch({ "GET /f": json(200, state) });
    assert.equal(await frontRowSeats("/f", "a.hang").available(), want);
  }
  fakeFetch({ "GET /f": json(503, { error: "the stage is not configured" }) });
  assert.equal(await frontRowSeats("/f", "a.hang").available(), false);
});

test("renews a seat, gives it up when it lapses, and releases it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let renewal = 204;
  const calls = fakeFetch({
    "POST /f": json(201, seat),
    "POST /f/S1": () => new Response(null, { status: renewal }),
    "DELETE /f/S1": () => new Response(null, { status: 204 }),
  });
  let lost = 0;
  const held = await frontRowSeats("/f", "a.hang").take(() => lost++);
  assert.deepEqual([held.url, held.token], [seat.url, seat.token]);
  t.mock.timers.tick(10_000);
  await new Promise((resolve) => setImmediate(resolve));
  renewal = 404;
  t.mock.timers.tick(10_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lost, 1);
  held.release();
  assert.deepEqual(calls, ["POST /f", "POST /f/S1", "POST /f/S1", "DELETE /f/S1"]);

  fakeFetch({ "POST /f": json(409, { error: "the front row is full" }) });
  await assert.rejects(
    frontRowSeats("/f", "a.hang").take(() => {}),
    /the front row is full/,
  );
});

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { PlayerEvents, Tier } from "./player.ts";
import { type QoEBatch, type QoESource, reportQoE } from "./qoe.ts";

/** A player the test speaks for. */
function fakePlayer() {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const player = {
    tier: "live" as Tier,
    paused: false,
    on(type: string, listener: (value: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
      return () => listeners.get(type)?.delete(listener);
    },
  };
  const emit = <E extends keyof PlayerEvents>(type: E, value: PlayerEvents[E]) => {
    for (const listener of listeners.get(type) ?? []) listener(value);
  };
  return { player, source: player as unknown as QoESource, emit, listeners };
}

function collector(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const sent: QoEBatch[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/qoe");
    assert.equal((init.headers as Record<string, string>)["Content-Type"], "application/json");
    sent.push(JSON.parse(init.body as string));
    return new Response(null, { status: 204 });
  });
  return sent;
}

test("sends startup, tiers, rungs, errors, rebuffers and latency in batches", (t) => {
  const sent = collector(t);
  const { player, source, emit } = fakePlayer();
  const stop = reportQoE(source, { url: "/api/qoe", broadcast: "alice.hang" });

  emit("tier", { tier: "live", reason: "start" });
  emit("rung", { id: "720p", width: 1280, height: 720, bitrate: 3_000_000 });
  t.mock.timers.tick(900);
  emit("startup", { ms: 900 });
  t.mock.timers.tick(3_500);
  emit("latency", { ms: 310, targetMs: 300 });
  t.mock.timers.tick(600);
  assert.equal(sent.length, 0);
  emit("error", { code: "connection", message: "x".repeat(500), fatal: false });
  player.tier = "fallback";
  emit("tier", { tier: "fallback", reason: "stalls" });
  emit("rebuffer", { ms: 2_100 });
  t.mock.timers.tick(5_000);

  assert.equal(sent.length, 1);
  const [batch] = sent;
  assert.equal(batch.broadcast, "alice.hang");
  assert.match(batch.session, /^[0-9a-f]{32}$/);
  assert.deepEqual(
    batch.events.map((e) => e.type),
    ["tier", "rung", "startup", "latency", "error", "tier", "rebuffer"],
  );
  assert.deepEqual(batch.events[3], {
    t: 1_005_000,
    type: "latency",
    ms: 310,
    target_ms: 300,
    tier: "live",
  });
  assert.deepEqual(batch.events[6], {
    t: 1_005_000,
    type: "rebuffer",
    ms: 2_100,
    tier: "fallback",
  });
  const error = batch.events[4];
  assert.equal(error.type === "error" && error.message.length, 200);

  // Nothing new: nothing sent. A switch makes the last latency reading stale.
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 1);

  emit("rung", { id: "360p" });
  stop();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].events, [
    { t: 1_020_000, type: "rung", tier: "fallback", rung: "360p" },
  ]);
  assert.equal(sent[1].session, batch.session);
});

test("records no latency while paused or without a fresh reading", (t) => {
  const sent = collector(t);
  const { player, source, emit } = fakePlayer();
  const stop = reportQoE(source, { url: "/api/qoe", broadcast: "a.hang", latencyMs: 1_000 });
  emit("latency", { ms: 300, targetMs: 300 });
  player.paused = true;
  t.mock.timers.tick(1_000);
  player.paused = false;
  t.mock.timers.tick(2_000);
  stop();
  assert.deepEqual(sent, []);
});

test("sends at once when 50 events have gathered, and stops listening when stopped", (t) => {
  const sent = collector(t);
  const { source, emit, listeners } = fakePlayer();
  const stop = reportQoE(source, { url: "/api/qoe", broadcast: "a.hang" });
  for (let i = 0; i < 50; i++) emit("rung", { id: String(i) });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].events.length, 50);
  stop();
  for (const set of listeners.values()) assert.equal(set.size, 0);
});

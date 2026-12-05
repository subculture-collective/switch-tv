import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Emit,
  type Engine,
  type EngineOptions,
  Player,
  type PlayerOptions,
} from "./player.ts";

/** A player over an engine that records what it is told. */
function play(options: Partial<PlayerOptions> = {}) {
  const calls: unknown[][] = [];
  let emit: Emit | undefined;
  const engine: Engine = {
    tier: "live",
    setPaused: (paused) => calls.push(["paused", paused]),
    setAudio: (muted, volume) => calls.push(["audio", muted, volume]),
    wallClock: () => 1_733_270_400_000,
    close: () => calls.push(["close"]),
  };
  let created: EngineOptions | undefined;
  const player = new Player(
    (_container, engineOptions, engineEmit) => {
      created = engineOptions;
      emit = engineEmit;
      return engine;
    },
    {} as HTMLElement,
    { relayUrl: "http://127.0.0.1:1", broadcast: "a.hang", ...options },
  );
  assert.ok(emit);
  return { player, calls, emit, created };
}

test("starts the engine unmuted at full volume unless told otherwise", async () => {
  const { created } = play();
  assert.ok(created);
  const { relay, ...rest } = created;
  assert.deepEqual(rest, { broadcast: "a.hang", muted: false, volume: 1 });
  assert.deepEqual(await relay(), { url: "http://127.0.0.1:1" });
  assert.equal(play({ muted: true, volume: 7 }).created?.volume, 1);
});

test("hands the engine the session function, which fetches tokens", async () => {
  const session = async () => ({ url: "https://relay.example/?jwt=t", ttlMs: 60_000 });
  const { created } = play({ relayUrl: undefined, session });
  assert.equal(created?.relay, session);
  assert.throws(() => play({ relayUrl: undefined }), /relayUrl or session/);
});

test("passes play and pause on once per change", () => {
  const { player, calls } = play();
  player.play();
  player.pause();
  player.pause();
  assert.equal(player.paused, true);
  player.play();
  assert.deepEqual(calls, [
    ["paused", true],
    ["paused", false],
  ]);
});

test("keeps mute and volume apart and clamps the volume", () => {
  const { player, calls } = play();
  player.muted = true;
  player.volume = 0.4;
  player.volume = -1;
  player.muted = false;
  assert.deepEqual(calls, [
    ["audio", true, 1],
    ["audio", true, 0.4],
    ["audio", true, 0],
    ["audio", false, 0],
  ]);
});

test("delivers events, repeating the latest one to a late listener", () => {
  const { player, emit } = play();
  emit("rung", { id: "low" });
  const seen: string[] = [];
  const stop = player.on("rung", (rung) => seen.push(rung.id));
  emit("rung", { id: "high" });
  stop();
  emit("rung", { id: "unheard" });
  assert.deepEqual(seen, ["low", "high"]);
  assert.equal(player.rung?.id, "unheard");

  const tiers: string[] = [];
  player.on("tier", (tier) => tiers.push(tier));
  assert.deepEqual(tiers, ["live"]);
  assert.equal(player.latency, undefined);
});

test("gives the engine's wall clock as a date until closed", () => {
  const { player } = play();
  assert.equal(player.wallClock?.toISOString(), "2024-12-04T00:00:00.000Z");
  player.close();
  assert.equal(player.wallClock, undefined);
});

test("closes the engine once and then stays quiet", () => {
  const { player, calls, emit } = play();
  const seen: number[] = [];
  player.on("latency", ({ ms }) => seen.push(ms));
  player.close();
  player.close();
  player.pause();
  player.muted = true;
  emit("latency", { ms: 1, targetMs: 1 });
  assert.deepEqual(calls, [["close"]]);
  assert.deepEqual(seen, []);
});

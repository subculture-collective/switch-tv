import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  type Emit,
  type Engine,
  type EngineOptions,
  Player,
  type PlayerOptions,
  type StageSeat,
  type Tier,
  type TierChange,
} from "./player.ts";

/** Just enough of an element for the player's layers. */
class Layer {
  style = { cssText: "", position: "" };
  children: Layer[] = [];
  parent: Layer | undefined;
  append(child: Layer) {
    child.parent = this;
    this.children.push(child);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
}
globalThis.document = { createElement: () => new Layer() } as unknown as Document;

/** An engine that records what it is told and lets the test speak for it. */
interface Fake {
  tier: Tier;
  options: EngineOptions;
  emit: Emit;
  layer: Layer;
  calls: unknown[][];
}

/** A player over fake engines. */
function play(options: Partial<PlayerOptions> = {}, liveSupported = true) {
  const engines: Fake[] = [];
  const factory =
    (tier: Tier) =>
    (container: HTMLElement, engineOptions: EngineOptions, emit: Emit): Engine => {
      const calls: unknown[][] = [];
      engines.push({ tier, options: engineOptions, emit, layer: container as never, calls });
      return {
        tier,
        setPaused: (paused) => calls.push(["paused", paused]),
        setAudio: (muted, volume) => calls.push(["audio", muted, volume]),
        setRung: (rung) => calls.push(["rung", rung]),
        setPlaybackRate: (rate) => calls.push(["rate", rate]),
        wallClock: () => 1_733_270_400_000,
        close: () => calls.push(["close"]),
      };
    };
  const container = new Layer();
  const player = new Player(
    {
      live: factory("live"),
      fallback: factory("fallback"),
      stage: factory("stage"),
      liveSupported: () => liveSupported,
    },
    container as never,
    { relayUrl: "http://127.0.0.1:1", broadcast: "a.hang", ...options },
  );
  const tiers: TierChange[] = [];
  player.on("tier", (change) => tiers.push(change));
  const last = () => engines.at(-1) as Fake;
  return { player, engines, tiers, last, container };
}

const withFallback = { hlsUrl: "http://hls.example/a.hang/index.m3u8" };

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  return (ms: number) => t.mock.timers.tick(ms);
}

const closed = (engine: Fake) => engine.calls.some(([call]) => call === "close");

test("starts the engine unmuted at full volume unless told otherwise", async () => {
  const { last } = play();
  const { relay, hls, playback, ...rest } = last().options;
  assert.deepEqual(rest, { broadcast: "a.hang", muted: false, volume: 1 });
  assert.deepEqual(await relay(), { url: "http://127.0.0.1:1" });
  assert.equal(play({ muted: true, volume: 7 }).last().options.volume, 1);
});

test("hands the engine the session's tokens and LL-HLS playlist", async () => {
  const grant = { url: "https://relay.example/?jwt=t", ttlMs: 60_000, hlsUrl: "https://h/a.m3u8" };
  const session = play({ relayUrl: undefined, session: async () => grant });
  assert.deepEqual(await session.last().options.relay(), grant);
  assert.equal(await session.last().options.hls(), "https://h/a.m3u8");
  // An hlsUrl option wins over the session's.
  const own = play({ relayUrl: undefined, session: async () => grant, ...withFallback });
  assert.equal(await own.last().options.hls(), withFallback.hlsUrl);
  const none = play();
  await assert.rejects(none.last().options.hls(), /no LL-HLS playlist/);
  for (const { player } of [session, own, none]) player.close();
  assert.throws(() => play({ relayUrl: undefined }), /relayUrl or session/);
});

test("passes play and pause on once per change", () => {
  const { player, last } = play();
  player.play();
  player.pause();
  player.pause();
  assert.equal(player.paused, true);
  player.play();
  assert.deepEqual(last().calls, [
    ["paused", true],
    ["paused", false],
  ]);
});

test("keeps mute and volume apart and clamps the volume", () => {
  const { player, last } = play();
  player.muted = true;
  player.volume = 0.4;
  player.volume = -1;
  player.muted = false;
  assert.deepEqual(last().calls, [
    ["audio", true, 1],
    ["audio", true, 0.4],
    ["audio", true, 0],
    ["audio", false, 0],
  ]);
});

test("delivers events, repeating the latest one to a late listener", () => {
  const { player, last, tiers } = play();
  const { emit } = last();
  emit("rung", { id: "low" });
  const seen: string[] = [];
  const stop = player.on("rung", (rung) => seen.push(rung.id));
  emit("rung", { id: "high" });
  stop();
  emit("rung", { id: "unheard" });
  assert.deepEqual(seen, ["low", "high"]);
  assert.equal(player.rung?.id, "unheard");
  assert.deepEqual(tiers, [{ tier: "live", reason: "start" }]);
  assert.equal(player.latency, undefined);
});

test("gives the engine's wall clock as a date until closed", () => {
  const { player } = play();
  assert.equal(player.wallClock?.toISOString(), "2024-12-04T00:00:00.000Z");
  player.close();
  assert.equal(player.wallClock, undefined);
});

test("closes the engine once and then stays quiet", () => {
  const { player, last, container } = play();
  const seen: number[] = [];
  player.on("latency", ({ ms }) => seen.push(ms));
  player.close();
  player.close();
  player.pause();
  player.muted = true;
  last().emit("latency", { ms: 1, targetMs: 1 });
  assert.deepEqual(last().calls, [["close"]]);
  assert.deepEqual(seen, []);
  assert.deepEqual(container.children, []);
});

test("starts on LL-HLS in a browser that cannot play MoQ, and stays there", (t) => {
  const tick = clock(t);
  const { player, engines, tiers } = play(withFallback, false);
  assert.equal(player.tier, "fallback");
  assert.deepEqual(tiers, [{ tier: "fallback", reason: "unsupported" }]);
  tick(3_600_000);
  assert.equal(engines.length, 1);
});

test("without an LL-HLS playlist, stays on MoQ whatever happens", (t) => {
  const tick = clock(t);
  const { player, engines, last } = play({}, false);
  tick(5_000);
  last().options.playback("playing");
  last().options.playback("stalled");
  tick(5_000);
  last().emit("error", { code: "connection", message: "refused", fatal: true });
  assert.equal(player.tier, "live");
  assert.equal(engines.length, 1);
});

test("with a session that names no LL-HLS playlist, stays on MoQ", async (t) => {
  const tick = clock(t);
  const { player, engines, last } = play({
    relayUrl: undefined,
    session: async () => ({ url: "https://relay.example/?jwt=t", ttlMs: 60_000 }),
  });
  await last().options.relay();
  tick(5_000);
  last().options.playback("playing");
  last().options.playback("stalled");
  tick(5_000);
  last().emit("error", { code: "connection", message: "refused", fatal: true });
  assert.equal(player.tier, "live");
  assert.equal(engines.length, 1);
});

test("falls back to LL-HLS when MoQ shows no picture within 1.5 s", (t) => {
  const tick = clock(t);
  const { player, engines, tiers } = play(withFallback);
  tick(1_499);
  assert.equal(player.tier, "live");
  tick(1);
  assert.equal(player.tier, "fallback");
  assert.ok(closed(engines[0]));
  assert.equal(engines[1].layer.style.cssText, "");
  assert.deepEqual(tiers.at(-1), { tier: "fallback", reason: "timeout" });

  // In time, MoQ stays.
  const ontime = play(withFallback);
  tick(1_000);
  ontime.last().options.playback("playing");
  tick(5_000);
  assert.equal(ontime.player.tier, "live");
});

test("falls back when MoQ fails for good, instead of reporting the error", (t) => {
  const tick = clock(t);
  const { player, engines, tiers } = play(withFallback);
  const errors: unknown[] = [];
  player.on("error", (error) => errors.push(error));
  engines[0].emit("error", { code: "connection", message: "flaky", fatal: false });
  engines[0].emit("error", { code: "unsupported", message: "no codec", fatal: true });
  assert.deepEqual(tiers.at(-1), { tier: "fallback", reason: "unsupported" });
  assert.equal(errors.length, 1);
  // A browser that cannot decode the stream is not asked again.
  tick(3_600_000);
  assert.equal(engines.length, 2);

  const refused = play(withFallback);
  refused.last().emit("error", { code: "connection", message: "refused", fatal: true });
  assert.deepEqual(refused.tiers.at(-1), { tier: "fallback", reason: "error" });
});

test("after three stalls within 30 s, starts LL-HLS behind MoQ and switches once it plays", (t) => {
  const tick = clock(t);
  const { player, engines, tiers, container } = play({ ...withFallback, volume: 0.5 });
  const moq = engines[0];
  for (let i = 0; i < 3; i++) {
    tick(1_000);
    moq.options.playback("playing");
    moq.options.playback("stalled");
  }
  assert.equal(engines.length, 2);
  const hls = engines[1];
  // Silent and out of sight while MoQ is still on screen.
  assert.equal(hls.tier, "fallback");
  assert.equal(hls.options.muted, true);
  assert.match(hls.layer.style.cssText, /opacity: 0/);
  assert.equal(player.tier, "live");

  hls.options.playback("playing");
  assert.equal(player.tier, "fallback");
  assert.deepEqual(tiers.at(-1), { tier: "fallback", reason: "stalls" });
  assert.equal(hls.layer.style.cssText, "");
  assert.deepEqual(hls.calls, [["audio", false, 0.5]]);
  assert.ok(closed(moq));
  assert.deepEqual(container.children[0].children, [hls.layer]);
});

test("one stall of 2 s is enough, and stalls more than 30 s apart are not", (t) => {
  const tick = clock(t);
  const long = play(withFallback);
  long.last().options.playback("playing");
  long.last().options.playback("stalled");
  tick(1_999);
  assert.equal(long.engines.length, 1);
  tick(1);
  assert.equal(long.engines.length, 2);

  const spread = play(withFallback);
  for (let i = 0; i < 3; i++) {
    spread.engines[0].options.playback("playing");
    spread.engines[0].options.playback("stalled");
    tick(1_000);
    spread.engines[0].options.playback("playing");
    tick(15_000);
  }
  assert.equal(spread.engines.length, 1);
});

test("keeps MoQ when LL-HLS does not play within 10 s", (t) => {
  const tick = clock(t);
  const { player, engines } = play(withFallback);
  engines[0].options.playback("playing");
  engines[0].options.playback("stalled");
  tick(2_000);
  tick(10_000);
  assert.ok(closed(engines[1]));
  assert.equal(player.tier, "live");
  // MoQ is still stalled, so LL-HLS is tried again.
  tick(2_000);
  assert.equal(engines.length, 3);
});

test("tries MoQ again after 10 s, then twice as long, and goes back once it plays", (t) => {
  const tick = clock(t);
  const { player, engines, tiers } = play(withFallback);
  tick(1_500);
  const hls = engines[1];
  tick(10_000);
  assert.equal(engines.length, 3);
  assert.equal(engines[2].tier, "live");
  assert.match(engines[2].layer.style.cssText, /opacity: 0/);
  // No picture: given up after 10 s, tried again 20 s later.
  tick(10_000);
  assert.ok(closed(engines[2]));
  tick(19_999);
  assert.equal(engines.length, 3);
  tick(1);
  engines[3].options.playback("playing");
  assert.equal(player.tier, "live");
  assert.deepEqual(tiers.at(-1), { tier: "live", reason: "retry" });
  assert.ok(closed(hls));
});

test("closes an engine started behind the one on screen", (t) => {
  clock(t);
  const { player, engines } = play(withFallback);
  engines[0].options.playback("playing");
  engines[0].options.playback("stalled");
  t.mock.timers.tick(2_000);
  player.close();
  assert.ok(engines.every(closed));
});

test("reports how long the first picture took, and each stall on screen", (t) => {
  const tick = clock(t);
  const { player, last } = play();
  const startups: number[] = [];
  const rebuffers: number[] = [];
  player.on("startup", ({ ms }) => startups.push(ms));
  player.on("rebuffer", ({ ms }) => rebuffers.push(ms));
  tick(800);
  last().options.playback("playing");
  tick(5_000);
  last().options.playback("stalled");
  tick(1_200);
  last().options.playback("playing");
  // A stall reported while paused is not the viewer waiting.
  player.pause();
  last().options.playback("stalled");
  player.play();
  last().options.playback("playing");
  assert.deepEqual(startups, [800]);
  assert.deepEqual(rebuffers, [1_200]);
});

test("ends startup and a stall with the switch to LL-HLS", (t) => {
  const tick = clock(t);
  const late = play(withFallback);
  const startups: number[] = [];
  late.player.on("startup", ({ ms }) => startups.push(ms));
  tick(1_500);
  tick(700);
  late.last().options.playback("playing");
  assert.deepEqual(startups, [2_200]);

  const stalled = play(withFallback);
  const rebuffers: number[] = [];
  stalled.player.on("rebuffer", ({ ms }) => rebuffers.push(ms));
  stalled.engines[0].options.playback("playing");
  stalled.engines[0].options.playback("stalled");
  tick(2_000);
  tick(900);
  // Nothing moves on screen until LL-HLS takes over.
  assert.deepEqual(rebuffers, []);
  stalled.engines[1].options.playback("playing");
  assert.deepEqual(rebuffers, [2_900]);
});

/** A front row with `free` seats that records what happens to them. */
function frontRow(free = 1) {
  const log: string[] = [];
  let lose: (() => void) | undefined;
  let seats = free;
  return {
    log,
    lose: () => lose?.(),
    setFree: (n: number) => {
      seats = n;
    },
    option: {
      available: async () => seats > 0,
      take: async (lost: () => void): Promise<StageSeat> => {
        if (seats <= 0) throw new Error("the front row is full");
        seats--;
        lose = lost;
        const n = log.filter((entry) => entry.startsWith("take")).length + 1;
        log.push(`take ${n}`);
        return {
          url: "wss://stage.example",
          token: `seat-${n}`,
          release: () => {
            seats++;
            log.push(`release ${n}`);
          },
        };
      },
    },
  };
}

/** Lets pending promises settle. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("offers the front row while a seat is free, and watches the room from one", async (t) => {
  const tick = clock(t);
  const seats = frontRow(1);
  const { player, engines, tiers, last } = play({ ...withFallback, frontRow: seats.option });
  const offers: boolean[] = [];
  player.on("frontRow", ({ available }) => offers.push(available));
  await settle();
  assert.deepEqual(offers, [true]);
  const moq = engines[0];
  moq.options.playback("playing");

  await player.joinFrontRow();
  const stage = last();
  assert.equal(stage.tier, "stage");
  assert.equal(stage.options.seat?.token, "seat-1");
  // It plays silently behind MoQ until it shows a picture.
  assert.equal(stage.layer.style.cssText.includes("opacity: 0"), true);
  assert.equal(stage.options.muted, true);
  assert.equal(closed(moq), false);
  stage.options.playback("playing");
  assert.equal(player.tier, "stage");
  assert.ok(closed(moq));
  assert.deepEqual(tiers.at(-1), { tier: "stage", reason: "seat" });
  // A slow-start timer or a retry never replaces the room.
  tick(600_000);
  await settle();
  assert.equal(player.tier, "stage");
  assert.deepEqual(offers, [true, false]);

  player.leaveFrontRow();
  assert.deepEqual(tiers.at(-1), { tier: "live", reason: "left" });
  assert.ok(closed(stage));
  assert.deepEqual(seats.log, ["take 1", "release 1"]);
  await settle();
  assert.deepEqual(offers, [true, false, true]);
  player.close();
});

test("a viewer over the cap stays on MoQ", async (t) => {
  clock(t);
  const seats = frontRow(0);
  const { player, engines } = play({ frontRow: seats.option });
  const offers: boolean[] = [];
  player.on("frontRow", ({ available }) => offers.push(available));
  await settle();
  assert.deepEqual(offers, [false]);
  await assert.rejects(player.joinFrontRow(), /the front row is full/);
  assert.equal(player.tier, "live");
  assert.equal(engines.length, 1);
  player.close();
});

test("without a front row or a stage engine, offers nothing", async () => {
  const { player } = play();
  await assert.rejects(player.joinFrontRow(), /no front row/);
  const offers: boolean[] = [];
  player.on("frontRow", ({ available }) => offers.push(available));
  await settle();
  assert.deepEqual(offers, []);
  player.close();
});

test("goes back to MoQ when the room drops the viewer or the seat lapses", async (t) => {
  const tick = clock(t);
  const seats = frontRow(2);
  const { player, tiers, last } = play({ ...withFallback, frontRow: seats.option });
  await player.joinFrontRow();
  last().options.playback("playing");
  last().emit("error", { code: "connection", message: "left the Stage room", fatal: true });
  assert.deepEqual(tiers.at(-1), { tier: "live", reason: "left" });
  // As at the start: LL-HLS if MoQ shows nothing within 1.5 s.
  tick(1_500);
  assert.deepEqual(tiers.at(-1), { tier: "fallback", reason: "timeout" });

  await player.joinFrontRow();
  last().options.playback("playing");
  assert.equal(player.tier, "stage");
  seats.lose();
  assert.deepEqual(tiers.at(-1), { tier: "live", reason: "left" });
  assert.deepEqual(seats.log, ["take 1", "release 1", "take 2", "release 2"]);
  player.close();
});

test("gives the seat back when the room shows no picture within 10 s", async (t) => {
  const tick = clock(t);
  const seats = frontRow(1);
  const { player, engines, last } = play({ frontRow: seats.option });
  engines[0].options.playback("playing");
  await player.joinFrontRow();
  const stage = last();
  tick(10_000);
  assert.ok(closed(stage));
  assert.equal(player.tier, "live");
  assert.equal(closed(engines[0]), false);
  assert.deepEqual(seats.log, ["take 1", "release 1"]);
  // Closing the player gives a held seat back too.
  await player.joinFrontRow();
  player.close();
  assert.deepEqual(seats.log, ["take 1", "release 1", "take 2", "release 2"]);
});

// The player's fallback from MoQ to LL-HLS (issue #22), and how each tier holds its latency
// and reports QoE (issue #27): a stream published to the relay and packaged as LL-HLS,
// played through a proxy in front of the relay that the tests can cut off.
import { type ChildProcess, spawn } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import type { Player, QoEBatch, TierChange } from "../player/index.ts";
import { HLS_HOLD } from "../player/latency.ts";
import { barcodeArgs } from "./publish-barcode.ts";
import {
  fallback,
  moq,
  moqEnv,
  ports,
  publishUrl,
  relayAuth,
  relayUrl,
  subscribeUrl,
} from "./stack.ts";

interface FallbackProbe {
  player: Player;
  tiers: TierChange[];
  latencies: number[];
  rebuffers: number[];
  /** The video's playback rate every 100 ms, on LL-HLS. */
  rates: number[];
}

declare global {
  interface Window {
    fallbackProbe: FallbackProbe;
  }
}

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });
// One stream and one proxy for all of them.
test.describe.configure({ mode: "serial" });

const children: ChildProcess[] = [];
let proxy: ReturnType<typeof relayProxy>;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  proxy = relayProxy(fallback.proxyPort, ports.relay);
  publish();
  // Source only: no ladder to transcode, so less load beside hls.spec.ts.
  const packager = fileURLToPath(new URL("../../services/packager/packager.sh", import.meta.url));
  children.push(
    spawn(packager, [`${fallback.stream}:source-only`], {
      env: {
        ...process.env,
        RELAY_URL: relayUrl,
        RELAY_SIGNING_KEY: relayAuth.signingKey,
        ...fallback.env,
      },
      stdio: ["ignore", "inherit", "inherit"],
    }),
  );
  await expect
    .poll(async () => (await fetch(fallback.url).catch(() => undefined))?.status, {
      timeout: 90_000,
    })
    .toBe(200);
});

test.afterEach(() => proxy.unblock());

test.afterAll(async () => {
  proxy.close();
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }),
  );
});

for (const api of ["WebTransport", "VideoDecoder"]) {
  test(`starts on LL-HLS without ${api}`, async ({ page }) => {
    await page.addInitScript((api) => {
      delete (window as unknown as Record<string, unknown>)[api];
    }, api);
    await mount(page);
    await expectHlsPlaying(page);
    expect(await tiers(page)).toEqual([{ tier: "fallback", reason: "unsupported" }]);
    // The playlist's dates are capture times, so the wall clock works on this tier too.
    const behind = await page.evaluate(
      () => Date.now() - (window.fallbackProbe.player.wallClock?.getTime() ?? 0),
    );
    expect(behind).toBeGreaterThan(0);
    expect(behind).toBeLessThan(5_000);
  });
}

test("starts on LL-HLS when MoQ shows no picture within 1.5 s", async ({ page }) => {
  proxy.block();
  await mount(page);
  await expect
    .poll(() => tiers(page), { timeout: 5_000 })
    .toEqual([
      { tier: "live", reason: "start" },
      { tier: "fallback", reason: "timeout" },
    ]);
  await expectHlsPlaying(page);
});

test("switches to LL-HLS when the relay is cut off mid-stream, and back once it returns", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await mount(page);
  await expect.poll(() => latencies(page), { timeout: 20_000 }).toBeGreaterThan(2);
  expect(await page.locator("#probe canvas").count()).toBe(1);

  proxy.block();
  const blockedAt = Date.now();
  await expect
    .poll(async () => (await tiers(page)).at(-1), { timeout: 20_000 })
    .toEqual({ tier: "fallback", reason: "stalls" });
  const summary = `on LL-HLS ${Date.now() - blockedAt} ms after the relay was cut off`;
  test.info().annotations.push({ type: "fallback", description: summary });
  console.log(`fallback: ${summary}`);
  // MoQ's canvas is gone and the video plays in its place.
  await expectHlsPlaying(page);
  expect(await page.locator("#probe canvas").count()).toBe(0);

  // The player tries MoQ again 10 s after falling back.
  proxy.unblock();
  await expect
    .poll(async () => (await tiers(page)).at(-1), { timeout: 30_000 })
    .toEqual({ tier: "live", reason: "retry" });
  expect(await page.locator("#probe video").count()).toBe(0);
  const before = await latencies(page);
  await expect.poll(() => latencies(page)).toBeGreaterThan(before + 2);
});

/**
 * Adds a player on the stream to a blank page, through the proxy, and records its events. It
 * reports QoE to the control plane every second. Without `hls` it stays on MoQ.
 */
async function mount(page: Page, { hls = true } = {}): Promise<void> {
  const relay = new URL(subscribeUrl(fallback.stream));
  relay.port = String(fallback.proxyPort);
  await page.goto("/e2e/blank.html");
  await page.evaluate(
    async ({ module, relayUrl, hlsUrl, broadcast }) => {
      const { createPlayer, reportQoE }: typeof import("../player/index.ts") = await import(module);
      const container = document.getElementById("probe") as HTMLElement;
      const player = createPlayer(container, { relayUrl, hlsUrl, broadcast, muted: true });
      reportQoE(player, { url: "/api/qoe", broadcast, flushMs: 1_000, latencyMs: 1_000 });
      const probe: FallbackProbe = { player, tiers: [], latencies: [], rebuffers: [], rates: [] };
      player.on("tier", (change) => probe.tiers.push(change));
      player.on("latency", ({ ms }) => probe.latencies.push(ms));
      player.on("rebuffer", ({ ms }) => probe.rebuffers.push(ms));
      setInterval(() => {
        const video = container.querySelector("video");
        if (video) probe.rates.push(video.playbackRate);
      }, 100);
      window.fallbackProbe = probe;
    },
    {
      module: "/player/index.ts",
      relayUrl: relay.href,
      hlsUrl: hls ? fallback.url : undefined,
      broadcast: fallback.stream,
    },
  );
}

test("plays MoQ close behind, back after a 2 s stall, and reports QoE", async ({ page }) => {
  test.setTimeout(90_000);
  const batches = qoeBatches(page);
  await mount(page, { hls: false });
  // The engine's "auto" delay, about 100 ms on loopback; below 300 ms counts as close.
  await expectNear(page, 150, 150, 20_000);

  proxy.block();
  await page.waitForTimeout(2_000);
  proxy.unblock();
  const resumedAt = Date.now();
  await expect.poll(() => rebuffers(page), { timeout: 20_000 }).toHaveLength(1);
  const [stall] = await rebuffers(page);
  expect(stall).toBeGreaterThan(1_000);
  const peak = Math.max(...(await page.evaluate(() => window.fallbackProbe.latencies)));
  expect(peak).toBeGreaterThan(1_500);
  // The "auto" delay grows to cover the late frames the stall left in its estimate and shrinks
  // again over about a minute (@moq/watch's 95th-percentile estimate, ~20 s half-life), so
  // after a stall MoQ settles steady under the plan's 1 s ceiling rather than back near 150 ms.
  const settled = await expectSettled(page, 1_000, 50, 20_000);
  const summary = `MoQ stalled ${stall} ms, latency peaked at ${peak} ms, steady at ${settled} ms ${Date.now() - resumedAt} ms after the relay returned`;
  test.info().annotations.push({ type: "latency", description: summary });
  console.log(`latency: ${summary}`);
  expect(await tiers(page)).toEqual([{ tier: "live", reason: "start" }]);

  // The control plane took every batch, with each kind of event the player had.
  await expect
    .poll(() => kinds(batches.accepted), { timeout: 10_000 })
    .toEqual(expect.arrayContaining(["tier", "rung", "startup", "latency", "rebuffer"]));
  expect(batches.refused).toEqual([]);
  const latency = batches.accepted.flatMap((b) => b.events).find((e) => e.type === "latency");
  expect(latency).toMatchObject({ tier: "live", target_ms: expect.any(Number) });
  expect(latency?.target_ms).toBeGreaterThan(0);
});

test("holds LL-HLS 2.5 s behind by changing the rate at most 5%, back after a 2 s stall", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).WebTransport;
  });
  const batches = qoeBatches(page);
  await mount(page);
  await expectHlsPlaying(page);
  await expectNear(page, HLS_HOLD.targetMs, 200, 60_000);

  // Holds every LL-HLS request until the buffer has run dry and the video has waited 2 s.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${new URL(fallback.url).origin}/**`, async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  const video = page.locator("#probe video");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 })
    .toBeLessThan(3);
  await page.waitForTimeout(2_000);
  release();
  await page.unroute(`${new URL(fallback.url).origin}/**`);
  const resumedAt = Date.now();

  await expect.poll(() => rebuffers(page), { timeout: 20_000 }).toHaveLength(1);
  const [stall] = await rebuffers(page);
  expect(stall).toBeGreaterThan(1_500);
  await expect
    .poll(async () => (await page.evaluate(() => window.fallbackProbe.latencies)).at(-1))
    .toBeGreaterThan(HLS_HOLD.targetMs + 1_000);
  const behind = (await page.evaluate(() => window.fallbackProbe.latencies)).at(-1) ?? 0;
  await expectNear(page, HLS_HOLD.targetMs, 200, 100_000);
  const rates = await page.evaluate(() => window.fallbackProbe.rates);
  const summary = `LL-HLS stalled ${stall} ms, ${behind} ms behind after it, back within 200 ms of ${HLS_HOLD.targetMs} ms ${Date.now() - resumedAt} ms after; rates ${Math.min(...rates)} to ${Math.max(...rates)}`;
  test.info().annotations.push({ type: "latency", description: summary });
  console.log(`latency: ${summary}`);
  // It caught up by playing faster, never by more than 5% either way.
  expect(Math.max(...rates)).toBe(1.05);
  expect(Math.min(...rates)).toBeGreaterThanOrEqual(0.95);
  expect(await tiers(page)).toEqual([{ tier: "fallback", reason: "unsupported" }]);
  await expect
    .poll(() => kinds(batches.accepted), { timeout: 10_000 })
    .toEqual(expect.arrayContaining(["tier", "startup", "latency", "rebuffer"]));
  expect(batches.refused).toEqual([]);
});

/** Waits until the last three latency readings are within `margin` ms of `target`. */
async function expectNear(page: Page, target: number, margin: number, timeout: number) {
  await expect
    .poll(
      async () => {
        const last = (await page.evaluate(() => window.fallbackProbe.latencies)).slice(-3);
        return last.length === 3 && last.every((ms) => Math.abs(ms - target) <= margin);
      },
      { timeout, intervals: [500] },
    )
    .toBe(true);
}

/**
 * Waits until the last three latency readings are at most `ceiling` ms and within `spread` ms of
 * each other, and returns the newest.
 */
async function expectSettled(page: Page, ceiling: number, spread: number, timeout: number) {
  let last: number[] = [];
  await expect
    .poll(
      async () => {
        last = (await page.evaluate(() => window.fallbackProbe.latencies)).slice(-3);
        return (
          last.length === 3 &&
          last.every((ms) => ms <= ceiling) &&
          Math.max(...last) - Math.min(...last) <= spread
        );
      },
      { timeout, intervals: [500] },
    )
    .toBe(true);
  return last[2];
}

/** The QoE batches the page sends, by whether the control plane took them. */
function qoeBatches(page: Page) {
  const batches = { accepted: [] as QoEBatch[], refused: [] as string[] };
  page.on("response", (response) => {
    if (!response.url().endsWith("/api/qoe")) return;
    const body = response.request().postData() ?? "";
    if (response.status() === 204) batches.accepted.push(JSON.parse(body));
    else batches.refused.push(`${response.status()} ${body}`);
  });
  return batches;
}

function kinds(batches: QoEBatch[]): string[] {
  return [...new Set(batches.flatMap((b) => b.events.map((e) => e.type)))];
}

function rebuffers(page: Page): Promise<number[]> {
  return page.evaluate(() => window.fallbackProbe.rebuffers);
}

function tiers(page: Page): Promise<TierChange[]> {
  return page.evaluate(() => window.fallbackProbe.tiers);
}

function latencies(page: Page): Promise<number> {
  return page.evaluate(() => window.fallbackProbe.latencies.length);
}

/** Waits until the player's video moves, with the stream's size and LL-HLS latency readings. */
async function expectHlsPlaying(page: Page): Promise<void> {
  const video = page.locator("#probe video");
  await expect(video).toHaveJSProperty("videoHeight", 360, { timeout: 20_000 });
  const time = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
  const start = await time();
  await expect.poll(time).toBeGreaterThan(start + 1);
  await expect
    .poll(() => page.evaluate(() => window.fallbackProbe.player.latency?.ms))
    .toBeGreaterThan(0);
}

/** The barcode test picture, published to the relay. */
function publish(): void {
  const encoder = spawn("ffmpeg", barcodeArgs("-", { width: 640, height: 360, bitrate: "800k" }), {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const importer = spawn(
    moq,
    ["--connect", publishUrl(fallback.stream), "--broadcast", fallback.stream, "import", "ts"],
    { env: moqEnv, stdio: [encoder.stdout, "ignore", "ignore"] },
  );
  // The importer has its own end of the pipe; ffmpeg would block on this one.
  encoder.stdout.destroy();
  children.push(encoder, importer);
}

/**
 * Forwards UDP (QUIC) and TCP (the certificate fetch and WebSocket) from `port` to the relay
 * on `target`. Blocked, it drops everything in both directions, as a network that loses the
 * relay would: nothing is refused, nothing arrives.
 */
function relayProxy(port: number, target: number) {
  let blocked = false;
  const udp = dgram.createSocket("udp4");
  const upstreams = new Map<string, dgram.Socket>();
  udp.on("message", (message, from) => {
    if (blocked) return;
    const key = `${from.address}:${from.port}`;
    let upstream = upstreams.get(key);
    if (!upstream) {
      upstream = dgram.createSocket("udp4");
      upstream.on("message", (reply) => {
        if (!blocked) udp.send(reply, from.port, from.address);
      });
      upstreams.set(key, upstream);
    }
    upstream.send(message, target, "127.0.0.1");
  });
  udp.bind(port, "127.0.0.1");

  const sockets = new Set<net.Socket>();
  const tcp = net.createServer((client) => {
    const upstream = net.connect(target, "127.0.0.1");
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ]) {
      sockets.add(from);
      from.on("data", (data) => {
        if (!blocked) to.write(data);
      });
      from.on("close", () => {
        sockets.delete(from);
        to.destroy();
      });
      from.on("error", () => from.destroy());
    }
  });
  tcp.listen(port, "127.0.0.1");

  return {
    block() {
      blocked = true;
    },
    unblock() {
      blocked = false;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      for (const upstream of upstreams.values()) upstream.close();
      udp.close();
      tcp.close();
    },
  };
}

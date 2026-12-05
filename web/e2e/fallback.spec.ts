// The player's fallback from MoQ to LL-HLS (issue #22): a stream published to the relay
// and packaged as LL-HLS, played through a proxy in front of the relay that the tests
// can cut off.
import { type ChildProcess, spawn } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import type { Player, TierChange } from "../player/index.ts";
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

/** Adds a player on the stream to a blank page, through the proxy, and records its events. */
async function mount(page: Page): Promise<void> {
  const relay = new URL(subscribeUrl(fallback.stream));
  relay.port = String(fallback.proxyPort);
  await page.goto("/e2e/blank.html");
  await page.evaluate(
    async ({ module, relayUrl, hlsUrl, broadcast }) => {
      const { createPlayer }: typeof import("../player/index.ts") = await import(module);
      const container = document.getElementById("probe") as HTMLElement;
      const player = createPlayer(container, { relayUrl, hlsUrl, broadcast, muted: true });
      const probe: FallbackProbe = { player, tiers: [], latencies: [] };
      player.on("tier", (change) => probe.tiers.push(change));
      player.on("latency", ({ ms }) => probe.latencies.push(ms));
      window.fallbackProbe = probe;
    },
    {
      module: "/player/index.ts",
      relayUrl: relay.href,
      hlsUrl: fallback.url,
      broadcast: fallback.stream,
    },
  );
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

// The player component, driven through its own interface.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import type { Latency, Player, PlayerError, Rung, TierChange } from "../player/index.ts";
import { publishUrl, subscribeUrl } from "./stack.ts";

test.use({
  // Lets the audio context start without a click.
  launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
});

interface Probe {
  player: Player;
  tiers: TierChange[];
  rungs: Rung[];
  latencies: Latency[];
  errors: PlayerError[];
}

declare global {
  interface Window {
    probe: Probe;
    /** The gain of each audio node connected to the speakers. */
    speakers: Set<GainNode>;
    /** Pictures drawn on any canvas. */
    draws: number;
  }
}

test("plays the test broadcast and reports tier, rung and latency", async ({ page }) => {
  await mount(page);

  await expect.poll(() => readings(page), { timeout: 30_000 }).toBeGreaterThan(4);
  const { tiers, rungs, latencies, errors } = await page.evaluate(() => {
    const { tiers, rungs, latencies, errors } = window.probe;
    return { tiers, rungs, latencies, errors };
  });
  expect(tiers).toEqual([{ tier: "live", reason: "start" }]);
  expect(rungs.at(-1)).toMatchObject({ width: 1280, height: 720 });
  expect(errors).toEqual([]);
  for (const { ms, targetMs } of latencies) {
    expect(targetMs).toBeGreaterThan(0);
    expect(targetMs).toBeLessThan(1_000);
    expect(ms).toBeGreaterThanOrEqual(0);
    expect(ms).toBeLessThan(2_000);
  }
  // The smaller audio buffer needs it.
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
});

test("pause holds the picture and play resumes it", async ({ page }) => {
  await mount(page);
  await expect.poll(() => readings(page), { timeout: 30_000 }).toBeGreaterThan(0);
  const canvas = page.locator("#probe canvas");

  await page.evaluate(() => window.probe.player.pause());
  // Lets a picture already on its way land.
  await page.waitForTimeout(500);
  const held = await canvas.screenshot();
  const before = await readings(page);
  await page.waitForTimeout(1_500);
  expect(held.equals(await canvas.screenshot())).toBe(true);
  expect(await readings(page)).toBe(before);

  await page.evaluate(() => window.probe.player.play());
  await expect.poll(async () => held.equals(await canvas.screenshot())).toBe(false);
  // Back at the live edge, not playing out what was missed.
  await expect
    .poll(() => page.evaluate(() => window.probe.player.latency?.ms), { timeout: 10_000 })
    .toBeLessThan(1_000);
});

test("mute and volume control what reaches the speakers", async ({ page }) => {
  await page.addInitScript(() => {
    window.speakers = new Set();
    const { connect, disconnect } = AudioNode.prototype;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      if (this instanceof GainNode && args[0] instanceof AudioDestinationNode) {
        window.speakers.add(this);
      }
      return Reflect.apply(connect, this, args);
    } as typeof connect;
    AudioNode.prototype.disconnect = function (this: AudioNode, ...args: unknown[]) {
      if (this instanceof GainNode) window.speakers.delete(this);
      return Reflect.apply(disconnect, this, args);
    } as typeof disconnect;
  });
  await mount(page);
  const gains = () => page.evaluate(() => [...window.speakers].map((node) => node.gain.value));
  await expect.poll(() => readings(page), { timeout: 30_000 }).toBeGreaterThan(0);
  expect(await gains()).toEqual([]);

  await page.evaluate(() => {
    window.probe.player.volume = 0.5;
    window.probe.player.muted = false;
  });
  await expect.poll(gains).toEqual([expect.closeTo(0.5, 2)]);

  await page.evaluate(() => {
    window.probe.player.volume = 0.25;
  });
  await expect.poll(gains).toEqual([expect.closeTo(0.25, 2)]);

  await page.evaluate(() => {
    window.probe.player.muted = true;
  });
  await expect.poll(gains).toEqual([]);

  // Unmuting brings back the volume set before.
  await page.evaluate(() => {
    window.probe.player.muted = false;
  });
  await expect.poll(gains).toEqual([expect.closeTo(0.25, 2)]);
});

test("unmuting keeps the picture at its frame rate (#143)", async ({ page }) => {
  await page.addInitScript(() => {
    window.draws = 0;
    const { drawImage } = CanvasRenderingContext2D.prototype;
    CanvasRenderingContext2D.prototype.drawImage = function (
      this: CanvasRenderingContext2D,
      ...args: unknown[]
    ) {
      window.draws++;
      return Reflect.apply(drawImage, this, args);
    } as typeof drawImage;
  });
  await mount(page);
  await expect.poll(() => readings(page), { timeout: 30_000 }).toBeGreaterThan(4);
  const drawn = async (ms: number) => {
    const before = await page.evaluate(() => window.draws);
    await page.waitForTimeout(ms);
    return ((await page.evaluate(() => window.draws)) - before) / (ms / 1_000);
  };
  const muted = await drawn(3_000);
  await page.evaluate(() => {
    window.probe.player.muted = false;
  });
  await page.waitForTimeout(1_000);
  const unmuted = await drawn(5_000);
  console.log(`frames drawn a second: ${muted} muted, ${unmuted} unmuted`);
  // The test broadcast is 30 fps. A fixed 300 ms delay drew 5–10 a second once unmuted.
  expect(muted).toBeGreaterThan(25);
  expect(unmuted).toBeGreaterThan(20);
});

test("switches rung on screen as the size it is shown at changes", async ({ page }) => {
  const publisher = publishLadder("ladder.hang");
  try {
    await mount(page, { broadcast: "ladder.hang", width: 640 });
    const canvas = page.locator("#probe canvas");
    const onScreen = () => page.evaluate(() => window.probe.player.rung?.height);
    await expect(canvas).toHaveJSProperty("width", 640, { timeout: 30_000 });
    await expect.poll(onScreen).toBe(360);

    await page.locator("#probe").evaluate((element) => {
      element.style.width = "1280px";
    });
    await expect(canvas).toHaveJSProperty("width", 1280, { timeout: 10_000 });
    await expect.poll(onScreen).toBe(720);

    await page.locator("#probe").evaluate((element) => {
      element.style.width = "640px";
    });
    await expect(canvas).toHaveJSProperty("width", 640, { timeout: 10_000 });
    await expect.poll(onScreen).toBe(360);
    const heights = await page.evaluate(() => window.probe.rungs.map((rung) => rung.height));
    // A bitrate the publisher measures anew repeats a rung, and a catalog can list
    // one rendition before the other, so only the changes of size at the end count.
    const changes = heights.filter((height, i) => height !== heights[i - 1]);
    expect(changes.slice(-3)).toEqual([360, 720, 360]);
  } finally {
    await publisher.stop();
  }
});

test("reports a browser that can decode none of the video", async ({ page }) => {
  await page.addInitScript(() => {
    VideoDecoder.isConfigSupported = async (config) => ({ supported: false, config });
  });
  await mount(page);
  await expect
    .poll(() => page.evaluate(() => window.probe.errors[0]), { timeout: 15_000 })
    .toMatchObject({ code: "unsupported", fatal: true });
});

test("reports a relay it cannot reach", async ({ page }) => {
  await mount(page, { relayUrl: "http://127.0.0.1:1" });
  await expect
    .poll(() => page.evaluate(() => window.probe.errors[0]), { timeout: 15_000 })
    .toMatchObject({ code: "connection", fatal: false });
});

test("the watch page's controls drive the player", async ({ page }) => {
  await page.goto("/");
  const status = page.locator("#status");
  await expect(status).toHaveText(/^live · 720p · \d+\.\d\d s behind live$/, { timeout: 30_000 });
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(status).toHaveText("live · 720p · paused");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(status).toHaveText(/behind live$/);
  await page.getByRole("button", { name: "Unmute", exact: true }).click();
  await expect(page.getByRole("button", { name: "Mute", exact: true })).toBeVisible();
});

/** Adds a player to a page with nothing else on it and records its events. */
async function mount(
  page: Page,
  {
    broadcast = "test.hang",
    relayUrl = subscribeUrl(broadcast),
    width = 1280,
  }: { broadcast?: string; relayUrl?: string; width?: number } = {},
): Promise<void> {
  // Served by the web app. One that Playwright fulfils itself may not reach loopback.
  await page.goto("/e2e/blank.html");
  await page.evaluate(
    async ({ module, relayUrl, broadcast, width }) => {
      const { createPlayer }: typeof import("../player/index.ts") = await import(module);
      const container = document.getElementById("probe") as HTMLElement;
      container.style.width = `${width}px`;
      const player = createPlayer(container, { relayUrl, broadcast, muted: true });
      const probe: Probe = { player, tiers: [], rungs: [], latencies: [], errors: [] };
      player.on("tier", (tier) => probe.tiers.push(tier));
      player.on("rung", (rung) => probe.rungs.push(rung));
      player.on("latency", (latency) => probe.latencies.push(latency));
      player.on("error", (error) => probe.errors.push(error));
      window.probe = probe;
    },
    { module: "/player/index.ts", relayUrl, broadcast, width },
  );
}

function readings(page: Page): Promise<number> {
  return page.evaluate(() => window.probe.latencies.length);
}

/** Publishes one broadcast with a 720p and a 360p rung, keyframes aligned. */
function publishLadder(broadcast: string) {
  const moq =
    process.env.MOQ_BIN ?? fileURLToPath(new URL("../../.tools/bin/moq", import.meta.url));
  const ffmpeg = spawn(
    "ffmpeg",
    [
      ..."-nostdin -hide_banner -loglevel warning -re -f lavfi".split(" "),
      ...["-i", "testsrc2=size=1280x720:rate=30"],
      ...["-filter_complex", "[0:v]split[high][s];[s]scale=640:360[low]"],
      ..."-map [high] -map [low] -c:v libx264 -preset ultrafast -tune zerolatency".split(" "),
      ..."-g 30 -keyint_min 30 -sc_threshold 0 -bf 0 -b:v:0 2M -b:v:1 500k".split(" "),
      ..."-f mpegts -pes_payload_size 0 -muxdelay 0 -".split(" "),
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const importer = spawn(
    moq,
    ["--connect", publishUrl(broadcast), "--broadcast", broadcast, "import", "ts"],
    // moq refuses to start with an unknown MOQ_* variable in its environment.
    { env: { ...process.env, MOQ_BIN: undefined }, stdio: ["pipe", "ignore", "ignore"] },
  );
  ffmpeg.stdout.pipe(importer.stdin);
  // Writing into an importer that has just stopped is not a failure.
  importer.stdin.on("error", () => {});
  return {
    stop: async () => {
      await Promise.all([ffmpeg, importer].map(interrupt));
    },
  };
}

async function interrupt(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGINT");
  await exited;
}

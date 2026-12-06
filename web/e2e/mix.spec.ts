// The Stage mix end to end (#66): a streamer's own feed plays on the stream's
// broadcast; two guests join the streamer's Stage room, and services/mixer mixes
// the room into the same broadcast; the guests leave, and the feed returns. One
// viewer watches all of it without reloading. A second viewer joins during the mix.
//
// Each picture carries a clock the viewer reads per frame: the feed's barcode
// (publish-barcode.ts), each guest's barcode in their camera (guests.ts), and the
// compositor's own clock, which the mixer draws along the bottom with MIXER_CLOCK=1.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { expect, type Page, test } from "@playwright/test";
import type { Player } from "../player/index.ts";
import type { Tile } from "../src/mix-layout.ts";
import { signUp, unique } from "./accounts.ts";
import { guest, sees } from "./guests.ts";
import { barcodeArgs } from "./publish-barcode.ts";
import { control, mixed, subscribeUrl, webUrl } from "./stack.ts";

interface Sample {
  /** When the frame was on screen, Unix ms. */
  at: number;
  /** The player's wall-clock time for it. */
  wall: number;
  /** The clock along the bottom: the feed's, or the compositor's during the mix. */
  strip: number | undefined;
  /** The left guest's clock, in their tile of the mix. */
  tile: number | undefined;
  /** The mix's dark background shows above the tiles. */
  mixed: boolean;
  /** The player's latest latency reading, in ms. */
  latency: number | undefined;
}

declare global {
  interface Window {
    mixPlayer: Player;
    samples: Sample[];
    playerEvents: { type: string; at: number; value: unknown }[];
  }
}

const children: ChildProcess[] = [];

test.afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit");
    child.kill(child.spawnfile === "ffmpeg" ? "SIGINT" : "SIGTERM");
    await exited;
  }
});

/** With two people on camera the mix puts each in a 640x360 tile; the left one is this. */
const LEFT_TILE: Tile = { x: 0, y: 180, width: 640, height: 360 };

const median = (v: number[]) => v.toSorted((a, b) => a - b)[v.length >> 1];
const p95 = (v: number[]) =>
  v.toSorted((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * 0.95))];
const wrap = 2 ** 24;
/** `time` minus a clock reading mod 2^24, as burned.ts's sinceBurned. */
const since = (time: number, burned: number) =>
  Math.round(((time % wrap) - burned + wrap * 1.5) % wrap) - wrap / 2;

test("a Stage room is mixed into the stream's broadcast, and the streamer's feed returns", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const feed = spawn("ffmpeg", barcodeArgs(mixed.srtUrl), { stdio: "ignore" });
  children.push(feed);

  const streamer = `mx_${unique()}`;
  await signUp(page, streamer, "streamer");
  await page.goto(`${control.webUrl}/stage.html`);
  await page.getByRole("button", { name: "Make an invite link" }).click();
  await expect(page.getByRole("status")).toHaveText(/^invite link made/);
  const invite = await page.getByLabel("Invite link").inputValue();

  const viewer = await (await browser.newContext()).newPage();
  await openPlayer(viewer);
  await viewer.evaluate(sample, { module: "/e2e/burned.ts", tile: LEFT_TILE });
  // The feed plays: frames with the bottom clock and no guest.
  await expect
    .poll(() => viewer.evaluate(() => window.samples.filter((s) => s.strip && !s.mixed).length))
    .toBeGreaterThan(30);

  const log: string[] = [];
  const mixer = spawn(
    "node",
    ["../services/mixer/mixer.mjs", `${mixed.name}:${mixed.mixPort}:${streamer.toLowerCase()}`],
    {
      env: {
        ...process.env,
        MIXER_CONTROL_URL: control.internalUrl,
        MIXER_PAGE_URL: `${webUrl}/compositor.html`,
        MIXER_CLOCK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.push(mixer);
  for (const out of [mixer.stdout, mixer.stderr]) {
    out?.setEncoding("utf8").on("data", (text: string) => log.push(...text.trim().split("\n")));
  }
  await expect
    .poll(() => log.some((l) => l.includes("joining room")), { timeout: 30_000 })
    .toBe(true);

  const a = await guest(browser, invite, "guest_a");
  const b = await guest(browser, invite, "guest_b");
  await sees(a, "guest_b (guest)");
  await sees(b, "guest_a (guest)");
  await expect.poll(() => log.some((l) => l.endsWith(" on air")), { timeout: 30_000 }).toBe(true);
  // The viewer, still on the same page, now sees the guests.
  await expect
    .poll(() => viewer.evaluate(() => window.samples.filter((s) => s.tile !== undefined).length), {
      timeout: 30_000,
    })
    .toBeGreaterThan(0);

  // 10 s of the mix, and a viewer who joins during it.
  await viewer.waitForTimeout(5_000);
  const late = await (await browser.newContext()).newPage();
  const lateOpened = Date.now();
  await openPlayer(late);
  await late.evaluate(sample, { module: "/e2e/burned.ts", tile: LEFT_TILE });
  await expect.poll(() => late.evaluate(() => window.samples.length)).toBeGreaterThan(30);
  const lateSamples = await late.evaluate(() => window.samples);
  await late.context().close();
  await viewer.waitForTimeout(5_000);

  // Off stage: the guests leave, the mix ends and the feed returns.
  const left = Date.now();
  for (const guestPage of [a, b]) {
    await guestPage.getByRole("button", { name: "Leave" }).click();
  }
  await expect.poll(() => log.some((l) => l.endsWith(" off air")), { timeout: 30_000 }).toBe(true);
  await expect
    .poll(
      () =>
        viewer.evaluate(
          (after) => window.samples.filter((s) => s.at > after && !s.mixed && s.strip).length,
          left,
        ),
      { timeout: 30_000 },
    )
    .toBeGreaterThan(60);

  const samples = await viewer.evaluate(() => window.samples);
  const events = await viewer.evaluate(() => window.playerEvents);
  const firstMix = samples.findIndex((s) => s.mixed);
  const lastMix = samples.findLastIndex((s) => s.mixed);
  const mix = samples.filter((s) => s.tile !== undefined);
  const isFeed = (s: Sample) => !s.mixed && s.strip !== undefined;
  const before = samples.slice(0, firstMix).filter(isFeed);
  const after = samples.slice(lastMix + 1).filter(isFeed);
  const gaps = (from: number, to: number) =>
    Math.max(...samples.slice(from, to).map((s, i, all) => (i ? s.at - all[i - 1].at : 0)));
  const ms = (v: number[]) => ({ median: median(v), p95: p95(v), frames: v.length });
  const result = {
    // Guest camera to the viewer's screen, through LiveKit, the compositor, WHIP, ingest and MoQ.
    guestToViewer: ms(mix.map((s) => since(s.at, s.tile as number))),
    // The compositor's canvas to the viewer's screen: encode, WHIP, ingest and MoQ.
    compositorToViewer: ms(mix.flatMap((s) => (s.strip === undefined ? [] : since(s.at, s.strip)))),
    // The player's wall clock minus the guest's capture time, and minus the compositor's.
    mixClockMinusGuest: ms(mix.map((s) => since(s.wall, s.tile as number))),
    mixClockMinusCompositor: ms(
      mix.flatMap((s) => (s.strip === undefined ? [] : since(s.wall, s.strip))),
    ),
    // The streamer's own feed, for comparison: ffmpeg's encoder to the viewer's screen.
    feedToViewer: ms(before.map((s) => since(s.at, s.strip as number))),
    feedClockBefore: ms(before.map((s) => since(s.wall, s.strip as number))),
    feedClockAfter: ms(after.map((s) => since(s.wall, s.strip as number))),
    // The player's latency readings: on the feed, during the mix and on the feed again.
    latencyBefore: ms(before.flatMap((s) => s.latency ?? [])),
    latencyMix: ms(mix.flatMap((s) => s.latency ?? [])),
    latencyAfter: ms(after.flatMap((s) => s.latency ?? [])),
    // Longest time between two frames on screen around each switch.
    gapToMix: gaps(Math.max(0, firstMix - 5), firstMix + 5),
    gapToFeed: gaps(lastMix - 5, lastMix + 6),
    feedBackAfterLeaving: (after[0]?.at ?? Number.NaN) - left,
    // The late viewer's first frame: how old its picture was, and how long it took.
    lateFirstFrameAge:
      lateSamples[0].strip === undefined ? null : since(lateSamples[0].at, lateSamples[0].strip),
    lateFirstFrameAfter: lateSamples[0].at - lateOpened,
    events: events.map((e) => `${e.type} ${JSON.stringify(e.value)}`),
  };
  console.log(`mix: ${JSON.stringify(result)}`);
  await testInfo.attach("mix", {
    body: JSON.stringify(result, null, 2),
    contentType: "application/json",
  });
  await testInfo.attach("mixer log", { body: log.join("\n"), contentType: "text/plain" });

  expect(mix.length, "frames of the mix").toBeGreaterThan(150);
  // Guest to guest is under 300 ms (stage.spec.ts). Since #136 the player holds mix frames for
  // its 300 ms target like the feed's, so guest to viewer is that hold plus what LiveKit and the
  // compositor take; spike S7's 100 ms to a MoQ viewer had no hold. CI measured 346–408 ms.
  expect(result.guestToViewer.median).toBeLessThan(500);
  expect(result.guestToViewer.median - result.compositorToViewer.median).toBeLessThan(200);
  // The mix's clock is the time the compositor drew the frame: after the guest's camera by
  // what LiveKit takes, and within the 100 ms chat sync needs of the compositor's own clock.
  expect(result.mixClockMinusGuest.median).toBeGreaterThan(-50);
  expect(result.mixClockMinusGuest.median).toBeLessThan(300);
  expect(Math.abs(result.mixClockMinusCompositor.median)).toBeLessThanOrEqual(100);
  expect(Math.abs(result.feedClockAfter.median)).toBeLessThanOrEqual(100);
  // The latency reading holds the 300 ms target through the mix, as on the feed: the mix's
  // timestamps count from its own zero, and the player starts its reference again (#136).
  expect(Math.abs(result.latencyMix.median - 300)).toBeLessThanOrEqual(100);
  expect(result.latencyMix.p95).toBeLessThan(1_000);
  // The broadcast never ended for the viewer: no error, no fallback, and the picture moved on.
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  expect(
    events.filter((e) => e.type === "tier").map((e) => (e.value as { tier: string }).tier),
  ).toEqual(["live"]);
  expect(result.gapToMix).toBeLessThan(2_000);
  expect(result.gapToFeed).toBeLessThan(2_000);
  // The mix ends 2 s after the last guest leaves, and the mixer ends its WHIP session at once.
  expect(result.feedBackAfterLeaving).toBeLessThan(5_000);
  // The ingest asks the compositor for a keyframe every second, so a late viewer starts near live.
  expect(result.lateFirstFrameAge).not.toBeNull();
  expect(result.lateFirstFrameAge as number).toBeLessThan(1_500);
});

/** Opens a bare player of the mixed stream as `window.mixPlayer`. */
async function openPlayer(page: Page): Promise<void> {
  await page.goto("/e2e/blank.html");
  await page.evaluate(
    async ({ module, relayUrl, broadcast }) => {
      const { createPlayer }: typeof import("../player/index.ts") = await import(module);
      const container = document.getElementById("probe") as HTMLElement;
      window.mixPlayer = createPlayer(container, { relayUrl, broadcast, muted: true });
    },
    { module: "/player/index.ts", relayUrl: subscribeUrl(mixed.name), broadcast: mixed.name },
  );
  await expect(page.locator("#probe canvas")).toHaveJSProperty("width", 1280, { timeout: 30_000 });
}

/** Runs in the page: records each new frame the player paints, and the player's events. */
async function sample({ module, tile }: { module: string; tile: Tile }): Promise<void> {
  const player = window.mixPlayer;
  const canvas = document.querySelector<HTMLCanvasElement>("#probe canvas");
  if (!canvas) throw new Error("no player canvas");
  const { burnedClock, readBarcode }: typeof import("./burned.ts") = await import(module);
  const strip = burnedClock(canvas);
  const row = new OffscreenCanvas(1280, 1).getContext("2d", { willReadFrequently: true });
  if (!row) throw new Error("no 2d context");
  const inTile = () => {
    // One row through the middle of the guest's strip, the bottom 1/18 of their picture.
    const y = tile.y + tile.height - Math.round(tile.height / 36);
    row.drawImage(canvas, tile.x, y, tile.width, 1, 0, 0, 1280, 1);
    const pixels = row.getImageData(0, 0, 1280, 1).data;
    return readBarcode((x) => pixels[x * 4 + 1], 1280);
  };
  // The compositor fills the picture with #111 before drawing the tiles, and two tiles leave
  // the top quarter clear. The feed's test picture is coloured there.
  const corner = new OffscreenCanvas(1280, 1).getContext("2d", { willReadFrequently: true });
  if (!corner) throw new Error("no 2d context");
  const background = () => {
    corner.drawImage(canvas, 0, 90, 1280, 1, 0, 0, 1280, 1);
    const pixels = corner.getImageData(0, 0, 1280, 1).data;
    return [100, 640, 1180].every((x) =>
      [0, 1, 2].every((c) => pixels[x * 4 + c] > 5 && pixels[x * 4 + c] < 35),
    );
  };
  window.samples = [];
  window.playerEvents = [];
  for (const type of ["tier", "error", "rebuffer"] as const) {
    player.on(type, (value) => window.playerEvents.push({ type, at: Date.now(), value }));
  }
  let last: number | undefined;
  // A message posted from an animation frame runs after the player has painted in it.
  const next = () =>
    requestAnimationFrame(() => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        const wall = player.wallClock?.getTime();
        if (wall !== undefined && wall !== last) {
          last = wall;
          window.samples.push({
            at: Date.now(),
            wall,
            strip: strip(),
            tile: inTile(),
            mixed: background(),
            latency: player.latency?.ms,
          });
        }
        next();
      };
      channel.port2.postMessage(null);
    });
  next();
}

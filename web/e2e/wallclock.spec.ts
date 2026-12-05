// Capture wall-clock time end to end: an ffmpeg SRT stream draws the wall clock
// into each frame as a barcode (as in spike S1). The wall-clock time the player
// derives for the frame on screen must match it, and a chat message must appear
// when the frame on screen reaches the message's server time. Both publish the same
// stream, so they stay in one file, which runs them one at a time.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { expect, type Page, test } from "@playwright/test";
import type { Player } from "../player/index.ts";
import { signUp } from "./accounts.ts";
import { control, streams, subscribeUrl } from "./stack.ts";

declare global {
  interface Window {
    clockPlayer: Player;
    shownMessages: { offset: number | undefined; held: number }[];
  }
}

let ffmpeg: ChildProcess | undefined;

test.afterEach(async () => {
  if (!ffmpeg || ffmpeg.exitCode !== null || ffmpeg.signalCode !== null) return;
  const exited = once(ffmpeg, "exit");
  ffmpeg.kill("SIGINT");
  await exited;
});

test("the player's wall clock for an SRT frame matches the clock burned into it", async ({
  page,
}) => {
  ffmpeg = publishBarcode(streams.clock.srtUrl);
  await openProbe(page);

  const offsets = await page.evaluate(sampleOffsets, { count: 60, module: "/e2e/burned.ts" });
  const sorted = offsets.toSorted((a, b) => a - b);
  const summary = `${offsets.length} frames, offset ms: min ${sorted[0]}, median ${sorted[sorted.length >> 1]}, max ${sorted.at(-1)}`;
  test.info().annotations.push({ type: "offsets", description: summary });
  console.log(`wallclock: ${summary}`);

  expect(offsets).toHaveLength(60);
  // The target (#39) is 100 ms. A single sample also carries up to one frame (33 ms) of
  // paint timing, and loaded CI runners showed isolated samples of 103-105 ms, so the
  // target applies to the median and each sample may exceed it by one frame plus slack.
  expect(Math.abs(sorted[sorted.length >> 1])).toBeLessThanOrEqual(100);
  for (const offset of offsets) expect(Math.abs(offset)).toBeLessThanOrEqual(150);
});

// A viewer close to live, and one about as far behind as on LL-HLS: the longer SRT
// receive latency delays the picture without moving the clock burned into it.
for (const latencyMs of [120, 3000]) {
  test(`a chat message appears with its frame, ${latencyMs} ms of SRT latency`, async ({
    page,
    browser,
  }) => {
    const { name, srtUrl } = streams.clock;
    ffmpeg = publishBarcode(srtUrl.replace(/latency=\d+/, `latency=${latencyMs * 1000}`));
    // The viewer reads as a guest; a signed-in page sends.
    await page.goto(`/?broadcast=${name}`);
    await expect(page.locator("#player canvas")).toHaveJSProperty("width", 1280, {
      timeout: 30_000,
    });
    await expect(page.locator("#chat-status")).toHaveText(`reading chat:${name}; sign in to send`);
    // The relay can still be serving the previous test's stream when the page opens.
    await page.waitForTimeout(latencyMs + 3000);

    // How far the player's clock is from the burned one differs from one ffmpeg
    // session to the next, and chat can only be as close as that clock.
    const probe = await (await browser.newContext()).newPage();
    await openProbe(probe);
    const errors = await probe.evaluate(sampleOffsets, { count: 30, module: "/e2e/burned.ts" });
    const clockError = errors.toSorted((a, b) => a - b)[errors.length >> 1];
    await probe.context().close();

    // The channel keeps history across runs, so this run's messages carry a tag.
    const tag = `sync-${Date.now()}`;
    await page.evaluate(watchChat, { tag, module: "/e2e/burned.ts" });
    const sender = await (await browser.newContext()).newPage();
    const senderName = `sender_${Date.now()}`;
    await signUp(sender, senderName);
    await sender.goto(`${control.webUrl}/chat.html?broadcast=${name}`);
    await expect(sender.getByRole("status")).toHaveText(`joined chat:${name} as ${senderName}`);
    const count = 20;
    for (let i = 0; i < count; i++) {
      await sender.getByLabel("Message").fill(`${tag} ${i}`);
      await sender.getByLabel("Message").press("Enter");
      // Spread the messages over different points between frames and ticks.
      await sender.waitForTimeout(137);
    }
    await expect(page.locator("#chat-log li", { hasText: tag })).toHaveCount(count, {
      timeout: 15_000,
    });
    const shown = await page.evaluate(() => window.shownMessages);
    await sender.context().close();

    const offsets = shown.flatMap((message) => message.offset ?? []).toSorted((a, b) => a - b);
    const held = shown.map((message) => message.held).toSorted((a, b) => a - b);
    const range = (v: number[]) => `min ${v[0]}, median ${v[v.length >> 1]}, max ${v.at(-1)}`;
    const summary = `${latencyMs} ms SRT latency, ${offsets.length} messages, ms: frame on screen minus message time ${range(offsets)}; shown after receipt ${range(held)}; player clock minus burned clock ${clockError}`;
    test.info().annotations.push({ type: "offsets", description: summary });
    console.log(`chat sync: ${summary}`);

    // Far behind, every message waited for the picture. Close to live, a session
    // whose clock runs far ahead can leave nothing to wait for.
    if (latencyMs > 1000) expect(held[0]).toBeGreaterThan(latencyMs - 500);
    // A frame whose barcode did not decode gives no offset; that should be rare.
    expect(offsets.length).toBeGreaterThanOrEqual(count - 2);
    // Frame on screen minus message time, with this session's clock error taken out
    // (the test above bounds that error). The panel adds up to a 50 ms tick and a
    // frame; the rest is slack for a loaded runner. Chat that did not wait would
    // be early by the whole delay of the picture.
    const late = offsets.map((offset) => offset + clockError);
    expect(late[late.length >> 1]).toBeGreaterThanOrEqual(-20);
    expect(late[late.length >> 1]).toBeLessThanOrEqual(100);
    for (const ms of late) {
      expect(ms).toBeGreaterThanOrEqual(-50);
      expect(ms).toBeLessThanOrEqual(150);
    }
  });
}

/** Opens a bare player of the barcode stream as `window.clockPlayer`. */
async function openProbe(page: Page): Promise<void> {
  await page.goto("/e2e/blank.html");
  await page.evaluate(
    async ({ module, relayUrl, broadcast }) => {
      const { createPlayer }: typeof import("../player/index.ts") = await import(module);
      const container = document.getElementById("probe") as HTMLElement;
      window.clockPlayer = createPlayer(container, { relayUrl, broadcast, muted: true });
    },
    {
      module: "/player/index.ts",
      relayUrl: subscribeUrl(streams.clock.name),
      broadcast: streams.clock.name,
    },
  );
  await expect(page.locator("#probe canvas")).toHaveJSProperty("width", 1280, { timeout: 30_000 });
}

/**
 * Runs in the page: as each chat message with `tag` appears, notes the time burned
 * into the frame on screen minus the message's server time, and how long after that
 * server time it appeared.
 */
async function watchChat({ tag, module }: { tag: string; module: string }): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>("#player canvas");
  const log = document.querySelector("#chat-log");
  if (!canvas || !log) throw new Error("not the watch page");
  const { burnedClock, sinceBurned }: typeof import("./burned.ts") = await import(module);
  const burned = burnedClock(canvas);
  window.shownMessages = [];
  new MutationObserver((changes) => {
    const frame = burned();
    const now = Date.now();
    for (const node of changes.flatMap((change) => [...change.addedNodes])) {
      if (!(node instanceof HTMLElement) || !node.textContent?.includes(tag)) continue;
      const received = Number(node.dataset.receivedAt);
      window.shownMessages.push({
        // The frame's time minus the message's: negative when chat ran early.
        offset: frame === undefined ? undefined : -sinceBurned(received, frame),
        held: now - received,
      });
    }
  }).observe(log, { childList: true });
}

/**
 * Runs in the page: for `count` painted frames, the player's wall-clock time for the
 * frame minus the time burned into it, in milliseconds.
 */
async function sampleOffsets({
  count,
  module,
}: {
  count: number;
  module: string;
}): Promise<number[]> {
  const player = window.clockPlayer;
  const canvas = document.querySelector<HTMLCanvasElement>("#probe canvas");
  if (!canvas) throw new Error("no player canvas");
  const { burnedClock, sinceBurned }: typeof import("./burned.ts") = await import(module);
  const burned = burnedClock(canvas);

  // A message posted from an animation frame runs after the player has painted in it.
  const painted = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      }),
    );

  const offsets: number[] = [];
  let last: number | undefined;
  const deadline = performance.now() + 20_000;
  while (offsets.length < count && performance.now() < deadline) {
    await painted();
    const derived = player.wallClock?.getTime();
    if (derived === undefined || derived === last) continue;
    last = derived;
    const frame = burned();
    if (frame === undefined) continue;
    offsets.push(sinceBurned(derived, frame));
  }
  return offsets;
}

/**
 * Publishes a 720p30 test pattern over SRT with the wall clock drawn in as a barcode
 * (spikes/s1-impairment/publish-barcode.sh), at the moment each frame enters the encoder.
 *
 * Two settings keep the stream's timestamps on the wall clock, as a live encoder's are:
 * - `-readrate_initial_burst 0.001`: ffmpeg 7.1 reads 0 as unset and sends the first 0.5 s at
 *   once, which leaves every later timestamp 0.5 s ahead of real time.
 * - `-pcr_period 20`: the importer places a frame between the program clock references either
 *   side of it, so it holds each frame until the next one. ffmpeg's default spacing adds about
 *   0.1 s.
 */
function publishBarcode(url: string): ChildProcess {
  const value = "mod(floor(T*1000),16777216)";
  const bit = (n: string) => `mod(floor(${value}/pow(2,${n})),2)`;
  const check = `mod(${bit("(X-24)")}+${bit("(X-16)")}+${bit("(X-8)")}+mod(floor(165/pow(2,X-24)),2),2)`;
  const lum = `255*if(lt(X,24),${bit("X")},${check})`;
  const graph = [
    "[0:v]settb=1/1000000,setpts=RTCTIME,split[a][b]",
    `[b]crop=32:2:0:0,format=gray,geq=lum='${lum}',scale=1280:40:flags=neighbor[code]`,
    "[a][code]overlay=0:680,settb=1/30,setpts=N[out]",
  ].join(";");
  const args = `-nostdin -hide_banner -loglevel warning -re -readrate_initial_burst 0.001
    -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine=frequency=440:sample_rate=48000
    -filter_complex GRAPH -map [out] -map 1:a -r 30
    -c:v libx264 -preset ultrafast -tune zerolatency -g 30 -keyint_min 30 -bf 0 -b:v 3M
    -c:a aac -b:a 128k -f mpegts -pes_payload_size 0 -muxdelay 0 -pcr_period 20`;
  const argv = args.split(/\s+/).map((arg) => (arg === "GRAPH" ? graph : arg));
  return spawn("ffmpeg", [...argv, url], { stdio: "ignore" });
}

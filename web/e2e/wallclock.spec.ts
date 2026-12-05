// Capture wall-clock time end to end: an ffmpeg SRT stream draws the wall clock
// into each frame as a barcode (as in spike S1), and the wall-clock time the
// player derives for the frame on screen must match it.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { expect, test } from "@playwright/test";
import type { Player } from "../player/index.ts";
import { relayUrl, streams } from "./stack.ts";

declare global {
  interface Window {
    clockPlayer: Player;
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
  await page.goto("/e2e/blank.html");
  await page.evaluate(
    async ({ module, relayUrl, broadcast }) => {
      const { createPlayer }: typeof import("../player/index.ts") = await import(module);
      const container = document.getElementById("probe") as HTMLElement;
      window.clockPlayer = createPlayer(container, { relayUrl, broadcast, muted: true });
    },
    { module: "/player/index.ts", relayUrl, broadcast: streams.clock.name },
  );
  await expect(page.locator("#probe canvas")).toHaveJSProperty("width", 1280, { timeout: 30_000 });

  const offsets = await page.evaluate(sampleOffsets, 60);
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

/**
 * Runs in the page: for `count` painted frames, the player's wall-clock time for the
 * frame minus the time burned into it, in milliseconds.
 */
async function sampleOffsets(count: number): Promise<number[]> {
  const player = window.clockPlayer;
  const canvas = document.querySelector<HTMLCanvasElement>("#probe canvas");
  const surface = new OffscreenCanvas(1280, 1).getContext("2d", { willReadFrequently: true });
  if (!canvas || !surface) throw new Error("no player canvas");

  // The barcode's 32 blocks along y 680-720: bits 0-23 are the Unix time in
  // milliseconds mod 2^24, bits 24-31 a check byte, so a half-painted frame never decodes.
  const burned = () => {
    surface.drawImage(canvas, 0, 700, 1280, 1, 0, 0, 1280, 1);
    const row = surface.getImageData(0, 0, 1280, 1).data;
    let word = 0;
    for (let i = 0; i < 32; i++) {
      const green = row[(i * 40 + 20) * 4 + 1];
      if (green > 80 && green < 175) return undefined;
      if (green >= 175) word = (word | (1 << i)) >>> 0;
    }
    const value = word & 0xffffff;
    const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
    return check === word >>> 24 ? value : undefined;
  };
  // A message posted from an animation frame runs after the player has painted in it.
  const painted = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      }),
    );

  const wrap = 2 ** 24;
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
    offsets.push(Math.round(((derived % wrap) - frame + wrap * 1.5) % wrap) - wrap / 2);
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

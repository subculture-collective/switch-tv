// The LL-HLS path end to end: a stream with the wall clock burned in, its rendition
// ladder and the packager, checked against the relay and played with hls.js in
// low-latency mode.
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type Hls from "hls.js";
import { frameWallClock } from "../player/clock.ts";
import { barcodeArgs } from "./publish-barcode.ts";
import {
  hls,
  moq,
  moqEnv,
  publishUrl,
  relayAuth,
  relayToken,
  relayUrl,
  subscribeUrl,
} from "./stack.ts";

declare global {
  interface Window {
    Hls: typeof Hls;
    hlsPlayer: Hls;
  }
}

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ladder = `${hls.stream}/transcode.hang`;
const children: ChildProcess[] = [];

test.afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }),
  );
});

test("a live stream plays as LL-HLS with every rendition, dated by MoQ's capture clock", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const publisher = publish();
  start("../../services/transcode/transcode.sh", [hls.stream], {
    MOQ_CONNECT_TOKEN: relayToken({ subscribe: [hls.stream], publish: [ladder] }),
  });
  // The packager signs its own.
  start("../../services/packager/packager.sh", [hls.stream], {
    RELAY_SIGNING_KEY: relayAuth.signingKey,
  });

  // The multivariant playlist lists the source and both rungs, with the sound.
  await expect
    .poll(async () => (await multivariant())?.variants.map((v) => v.height), { timeout: 90_000 })
    .toEqual([540, 480, 360]);
  const master = await multivariant();
  if (!master?.audio) throw new Error("no audio rendition");
  const [source, mid, low] = master.variants;

  for (const url of [master.audio, ...master.variants.map((v) => v.url)]) {
    const playlist = await text(url);
    expect(playlist).toContain("CAN-BLOCK-RELOAD=YES");
    expect(Number(/PART-TARGET=([\d.]+)/.exec(playlist)?.[1])).toBeCloseTo(0.333, 2);
    expect(playlist).toContain("#EXT-X-PROGRAM-DATE-TIME:");
  }

  // Each rendition holds the very bytes the relay carries, so nothing was encoded
  // again, and dates them with the capture time the MoQ catalog's clock gives.
  const sourceTrack = Object.keys((await catalog(hls.stream)).video.renditions)[0];
  for (const rendition of [
    { variant: source, broadcast: hls.stream, track: sourceTrack },
    { variant: mid, broadcast: ladder, track: "video/480p" },
    { variant: low, broadcast: ladder, track: "video/360p" },
  ]) {
    const keyframe = await newestFrame(rendition.broadcast, rendition.track);
    // Long enough to be this picture's alone.
    const tail = keyframe.bytes.subarray(-256);
    const capture = frameWallClock(await catalog(rendition.broadcast), keyframe.ms);
    if (capture === undefined) throw new Error(`no clock in ${rendition.broadcast}`);
    let date: number | undefined;
    await expect
      .poll(async () => {
        date = await dateOf(rendition.variant.url, tail);
        return date;
      })
      .toBeDefined();
    expect(Math.abs((date as number) - capture)).toBeLessThanOrEqual(2);
  }
  // So is the sound: ffprobe times the relay's newest audio frame, found in a part
  // by its bytes, at the frame's own timestamp.
  const soundTrack = Object.keys((await catalog(hls.stream)).audio.renditions)[0];
  const frame = await newestFrame(hls.stream, soundTrack);
  await expect.poll(() => presentationTime(master.audio as string, frame.bytes)).toBeDefined();
  const soundAt = (await presentationTime(master.audio, frame.bytes)) as number;
  expect(Math.abs(soundAt - frame.ms)).toBeLessThanOrEqual(1);

  await page.goto("/e2e/blank.html");
  await page.addScriptTag({ path: file("../node_modules/hls.js/dist/hls.min.js") });
  await page.evaluate((url) => {
    const video = document.createElement("video");
    Object.assign(video, { muted: true, autoplay: true, playsInline: true });
    video.style.width = "960px";
    document.body.replaceChildren(video);
    window.hlsPlayer = new window.Hls({ lowLatencyMode: true });
    window.hlsPlayer.loadSource(url);
    window.hlsPlayer.attachMedia(video);
  }, hls.url);
  const height = () => page.evaluate(() => document.querySelector("video")?.videoHeight);
  await expect.poll(height, { timeout: 30_000 }).toBeGreaterThan(0);
  // Let hls.js settle at its live position.
  await page.waitForTimeout(5_000);

  // Switching rendition, as hls.js does when bandwidth changes, keeps both the
  // latency and the dates: the renditions share one timeline.
  const medians: number[] = [];
  for (const want of [540, 360, 480, 540]) {
    await page.evaluate((want) => {
      window.hlsPlayer.nextLevel = window.hlsPlayer.levels.findIndex((l) => l.height === want);
    }, want);
    await expect.poll(height, { timeout: 30_000 }).toBe(want);
    const samples = await page.evaluate(samplePlayback, { module: "/e2e/burned.ts", count: 45 });
    const latency = spread(samples.map((s) => s.latency));
    const dated = spread(samples.map((s) => s.dateError));
    const summary = `${want}p, ${samples.length} frames: behind capture ${latency.text}; playlist date minus burned clock ${dated.text}`;
    test.info().annotations.push({ type: "llhls", description: summary });
    console.log(`llhls: ${summary}`);

    expect(samples).toHaveLength(45);
    // Issue #18's target is 2-4 s behind live; less is not a fault.
    expect(latency.min).toBeGreaterThan(0);
    expect(latency.max).toBeLessThanOrEqual(4_000);
    // The dates are held to the capture time exactly above. How far the capture time
    // itself is from the burned clock is the publisher's and ingest's doing, and
    // varies with load (wallclock.spec.ts holds that), so this only bounds it.
    expect(Math.max(Math.abs(dated.min), Math.abs(dated.max))).toBeLessThanOrEqual(300);
    medians.push(dated.median);
  }
  // Every rendition dates the same picture alike, to within a frame.
  expect(Math.max(...medians) - Math.min(...medians)).toBeLessThanOrEqual(34);

  publisher.kill("SIGINT");
  await expect.poll(async () => (await fetch(hls.url)).status, { timeout: 20_000 }).toBe(404);
});

/**
 * Runs in the page: for `count` frames hls.js shows, how long after the time burned
 * into the frame it is shown, and how far the playlist's date for it is from that time.
 */
async function samplePlayback({ module, count }: { module: string; count: number }) {
  const { burnedClock, sinceBurned }: typeof import("./burned.ts") = await import(module);
  const video = document.querySelector("video") as HTMLVideoElement;
  const samples: { latency: number; dateError: number }[] = [];
  await new Promise<void>((resolve) => {
    const giveUp = setTimeout(resolve, 20_000);
    const onFrame: VideoFrameRequestCallback = (_, frame) => {
      // The size changes with the rendition.
      const burned = burnedClock(video, video.videoWidth, video.videoHeight)();
      const playing = window.hlsPlayer.playingDate;
      if (burned !== undefined && playing) {
        // `playingDate` is for `currentTime`; the callback's frame may be just off it.
        const date = playing.getTime() - (video.currentTime - frame.mediaTime) * 1000;
        samples.push({
          latency: sinceBurned(performance.timeOrigin + frame.expectedDisplayTime, burned),
          dateError: sinceBurned(date, burned),
        });
      }
      if (samples.length < count) {
        video.requestVideoFrameCallback(onFrame);
      } else {
        clearTimeout(giveUp);
        resolve();
      }
    };
    video.requestVideoFrameCallback(onFrame);
  });
  return samples;
}

function spread(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const [min, median, max] = [sorted[0], sorted[sorted.length >> 1], sorted.at(-1) as number];
  return { min, median, max, text: `min ${min}, median ${median}, max ${max} ms` };
}

/** The barcode test picture, published to the relay as `hls.stream`. */
function publish(): ChildProcess {
  const encoder = spawn("ffmpeg", barcodeArgs("-", { width: 960, height: 540, bitrate: "2500k" }), {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const importer = spawn(
    moq,
    ["--connect", publishUrl(hls.stream), "--broadcast", hls.stream, "import", "ts"],
    {
      env: moqEnv,
      stdio: [encoder.stdout, "ignore", "ignore"],
    },
  );
  // The importer has its own end of the pipe. Left open here as well, ffmpeg
  // would block on it, and ignore signals, once the importer is gone.
  encoder.stdout.destroy();
  children.push(encoder, importer);
  return encoder;
}

function start(script: string, args: string[], auth: Record<string, string>): void {
  const env = { ...process.env, RELAY_URL: relayUrl, ...hls.env, ...auth };
  // The packager's own lines help when this fails.
  const output = script.includes("packager") ? "inherit" : "ignore";
  children.push(spawn(file(script), args, { env, stdio: ["ignore", output, output] }));
}

async function catalog(broadcast: string) {
  const url = subscribeUrl(hls.stream);
  const args = ["--connect", url, "--broadcast", broadcast, "fetch", "catalog.json"];
  const { stdout } = await promisify(execFile)(moq, args, { env: moqEnv, timeout: 10_000 });
  return JSON.parse(stdout);
}

/** The first frame of a track's newest group, which for video is a keyframe. */
async function newestFrame(broadcast: string, track: string) {
  const url = subscribeUrl(hls.stream);
  const args = ["--connect", url, "--broadcast", broadcast, "fetch", "--json", track];
  const fetching = spawn(moq, args, {
    env: moqEnv,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
  });
  children.push(fetching);
  for await (const line of createInterface({ input: fetching.stdout })) {
    // A hang "legacy" frame is its timestamp in microseconds, a QUIC varint, and
    // the picture.
    const frame = Buffer.from(JSON.parse(line).payload, "base64");
    const length = 1 << (frame[0] >> 6);
    let timestamp = BigInt(frame[0] & 0x3f);
    for (let i = 1; i < length; i++) timestamp = (timestamp << 8n) | BigInt(frame[i]);
    fetching.kill("SIGTERM");
    return { ms: Number(timestamp) / 1000, bytes: frame.subarray(length) };
  }
  throw new Error(`no frame of ${broadcast} ${track}`);
}

/** The multivariant playlist's variants and sound, once the packager serves it. */
async function multivariant() {
  const response = await fetch(hls.url).catch(() => undefined);
  if (!response?.ok) return undefined;
  const lines = (await response.text()).split("\n");
  const absolute = (uri: string) => new URL(uri, hls.url).href;
  const audio = lines.find((l) => l.startsWith("#EXT-X-MEDIA:TYPE=AUDIO"));
  return {
    audio: audio && absolute(/URI="([^"]+)"/.exec(audio)?.[1] ?? ""),
    variants: lines.flatMap((line, i) => {
      const height = /^#EXT-X-STREAM-INF:.*RESOLUTION=\d+x(\d+)/.exec(line)?.[1];
      return height ? [{ height: Number(height), url: absolute(lines[i + 1]) }] : [];
    }),
  };
}

async function text(url: string): Promise<string> {
  const response = await fetch(url);
  expect(response.status, url).toBe(200);
  return response.text();
}

/**
 * The presentation time, in milliseconds, of the packet with these bytes in the
 * parts an audio playlist lists.
 */
async function presentationTime(url: string, bytes: Buffer): Promise<number | undefined> {
  const playlist = await text(url);
  const init = /^#EXT-X-MAP:URI="([^"]+)"/m.exec(playlist)?.[1] as string;
  const parts = [...playlist.matchAll(/^#EXT-X-PART:.*URI="([^"]+)"/gm)].map((m) => m[1]);
  const files = await Promise.all(
    [init, ...parts].map(async (uri) => (await fetch(new URL(uri, url))).arrayBuffer()),
  );
  const probe = spawnSync(
    "ffprobe",
    "-v error -show_packets -show_data_hash md5 -show_entries packet=pts_time,data_hash -of json -".split(
      " ",
    ),
    { input: Buffer.concat(files.map((f) => Buffer.from(f))), encoding: "utf8" },
  );
  const hash = `MD5:${createHash("md5").update(bytes).digest("hex")}`;
  const packets: { pts_time: string; data_hash: string }[] = JSON.parse(probe.stdout).packets;
  const found = packets.find((p) => p.data_hash === hash);
  return found && Number(found.pts_time) * 1000;
}

/** The date a media playlist gives the segment that starts with these bytes. */
async function dateOf(url: string, keyframe: Buffer): Promise<number | undefined> {
  const lines = (await text(url)).split("\n");
  for (const [i, line] of lines.entries()) {
    if (!line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) continue;
    const uri = /URI="([^"]+)"/.exec(lines[i + 1])?.[1];
    if (!uri) continue;
    const part = Buffer.from(await (await fetch(new URL(uri, url))).arrayBuffer());
    if (part.includes(keyframe)) return Date.parse(line.slice(line.indexOf(":") + 1));
  }
  return undefined;
}

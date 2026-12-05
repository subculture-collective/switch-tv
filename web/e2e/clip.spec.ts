// Clips end to end: a viewer clips the last 30 s of a live stream with the wall clock burned
// in, and after it ends a stretch of its recording; each clip has its own page, which plays it
// in hls.js from byte ranges of the recorded segments, starting and ending where it should.
import type { ChildProcess } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { type burnedClock, sinceBurned } from "./burned.ts";
import { expectPlaying } from "./player.ts";
import { publishBarcode, record, stop, stopAll } from "./recording.ts";
import { control } from "./stack.ts";

const children: ChildProcess[] = [];
test.afterEach(() => stopAll(children));

interface Clip {
  id: string;
  started_at: string;
  duration_ms: number;
  playlist: string;
  page: string;
}

test("a viewer clips a live stream and its recording, and each clip plays from its own link", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const run = unique();
  const stream = `clip${run}.hang`;
  const recorder = record(stream, children);
  const publisher = publishBarcode(stream, children);
  await expect.poll(recorder.started, { timeout: 30_000, message: recorder.log() }).toBe(true);

  // Signed out, the watch page offers no clip.
  await page.goto(`${control.webUrl}/?broadcast=${stream}`);
  await expectPlaying(page, 1280, 720);
  await expect(page.locator("#clip")).toBeHidden();

  await signUp(page, `clip_${run}`);
  await page.goto(`${control.webUrl}/?broadcast=${stream}`);
  await expectPlaying(page, 1280, 720);
  // More than 30 s recorded.
  await page.waitForTimeout(36_000);
  const clickedAt = Date.now();
  await page.getByRole("button", { name: "Clip the last 30 s" }).click();
  const live = await followClip(page);
  console.log(`clip: live clip of ${live.duration_ms} ms from ${live.started_at}`);
  // 30 s, from the keyframe at or before its start.
  expect(live.duration_ms).toBeGreaterThanOrEqual(29_500);
  expect(live.duration_ms).toBeLessThan(31_500);
  const live_ = await playThrough(page, live);
  // It ends at the frame the viewer saw, a little behind live, or up to a second after it, at
  // the end of that frame's group.
  const behind = sinceBurned(clickedAt, live_.last);
  console.log(`clip: the live clip ends ${behind} ms before the click`);
  expect(behind).toBeGreaterThan(-1_000);
  expect(behind).toBeLessThan(3_000);

  // After the broadcast, a stretch of its recording.
  publisher.kill("SIGINT");
  let recording: { id: string; started_at: string } | undefined;
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`/api/vods?broadcast=${stream}`);
        [recording] = response.ok() ? (await response.json()).recordings : [];
        return recording !== undefined;
      },
      { timeout: 60_000, intervals: [1_000], message: recorder.log() },
    )
    .toBe(true);
  await page.goto(
    `${control.webUrl}/vod.html?broadcast=${stream}&recording=${recording?.id ?? ""}`,
  );
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("videoWidth", 1280, { timeout: 30_000 });
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = 12.5;
  });
  await page.getByLabel("Clip length (s)").fill("10");
  await page.getByRole("button", { name: "Clip from here" }).click();
  const past = await followClip(page);
  const offset = Date.parse(past.started_at) - Date.parse(recording?.started_at ?? "");
  console.log(`clip: recording clip of ${past.duration_ms} ms from ${offset} ms in`);
  // From the keyframe at or before 12.5 s, to 22.5 s.
  expect(offset).toBeGreaterThan(11_400);
  expect(offset).toBeLessThanOrEqual(12_500);
  expect(past.duration_ms).toBeGreaterThanOrEqual(10_000);
  expect(past.duration_ms).toBeLessThan(11_200);
  const media = await (
    await page.request.get(past.playlist.replace("index.m3u8", "source/index.m3u8"))
  ).text();
  expect(media).toContain("#EXT-X-BYTERANGE:");
  expect(media).toContain(`/api/vods/${stream}/${recording?.id}/source/`);
  await playThrough(page, past);
  await stop(recorder.child);
});

/** Follows the link the page shows to the clip it made, and reads the clip. */
async function followClip(page: Page): Promise<Clip> {
  const link = page.locator("#clip-link");
  await expect(link, (await page.locator("#clip-result").textContent()) ?? "").toBeVisible({
    timeout: 30_000,
  });
  await link.click();
  await expect(page).toHaveURL(/\/clip\.html\?id=/);
  const id = new URL(page.url()).searchParams.get("id");
  const response = await page.request.get(`/api/clips/${id}`);
  expect(response.ok()).toBe(true);
  return response.json();
}

/**
 * Plays the clip on its page: its first frame is the one captured at its start, and it runs
 * to its end in about its duration. Returns the burned clock of its last frame.
 */
async function playThrough(page: Page, clip: Clip): Promise<{ last: number }> {
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("videoWidth", 1280, { timeout: 30_000 });
  const duration = await video.evaluate((v: HTMLVideoElement) => v.duration);
  expect(Math.abs(duration * 1000 - clip.duration_ms)).toBeLessThan(1_000);
  const first = await frameAt(page, 0);
  const error = sinceBurned(Date.parse(clip.started_at), first);
  console.log(`clip: first frame ${error} ms from the clip's start`);
  expect(Math.abs(error)).toBeLessThan(1_000);
  const last = await frameAt(page, duration - 0.1);
  expect(sinceBurned(last, first) / 1000).toBeGreaterThan(duration - 1.5);
  await video.evaluate((v: HTMLVideoElement) => v.play());
  await expect(video).toHaveJSProperty("ended", true, { timeout: 15_000 });
  return { last };
}

/** The burned clock of the frame shown at `time` seconds. */
async function frameAt(page: Page, time: number): Promise<number> {
  const burned = await page.evaluate(
    async ({ module, time }) => {
      const { burnedClock: read }: { burnedClock: typeof burnedClock } = await import(module);
      const video = document.querySelector("video") as HTMLVideoElement;
      video.pause();
      const shown = new Promise<boolean>((resolve) => {
        video.requestVideoFrameCallback(() => resolve(true));
        setTimeout(() => resolve(false), 10_000);
      });
      video.currentTime = time;
      if (!(await shown)) {
        const ranges = [...Array(video.buffered.length).keys()].map(
          (i) => `${video.buffered.start(i)}-${video.buffered.end(i)}`,
        );
        throw new Error(
          `no frame at ${time} s of ${video.duration}; buffered ${ranges.join(", ")}`,
        );
      }
      return read(video, 1280, 720)();
    },
    { module: "/e2e/burned.ts", time },
  );
  expect(burned).toBeDefined();
  return burned as number;
}

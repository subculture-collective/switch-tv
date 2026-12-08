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
test.use({ permissions: ["clipboard-read", "clipboard-write"] });
test.afterEach(() => stopAll(children));
// Logs what the player does to its MediaSource, for a clip that does not play to its end.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const log: string[] = [];
    const sources: [string, SourceBuffer][] = [];
    const w = window as unknown as {
      mse: { log: string[]; sources: typeof sources };
      hlsTest: { debug: object; log: string[] };
    };
    w.mse = { log, sources };
    // hls.js's own log, which the clip page passes to it under test.
    const hlsLog: string[] = [];
    const keep =
      (level: string) =>
      (...args: unknown[]) => {
        hlsLog.push(`${performance.now().toFixed(0)} ${level} ${args.map(String).join(" ")}`);
        if (hlsLog.length > 3000) hlsLog.splice(0, 1000);
      };
    w.hlsTest = {
      debug: {
        trace: keep("trace"),
        debug: keep("debug"),
        log: keep("log"),
        info: keep("info"),
        warn: keep("warn"),
        error: keep("error"),
      },
      log: hlsLog,
    };
    const at = () =>
      (document.querySelector("video") as HTMLVideoElement | null)?.currentTime.toFixed(3);
    const add = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (this: MediaSource, type: string) {
      const buffer = add.call(this, type);
      sources.push([type.split("/")[0], buffer]);
      return buffer;
    };
    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (this: SourceBuffer, data: BufferSource) {
      const kind = sources.find(([, b]) => b === this)?.[0];
      log.push(
        `${at()} append ${kind} ${data.byteLength} B at offset ${this.timestampOffset.toFixed(3)}`,
      );
      return append.call(this, data);
    };
    const end = MediaSource.prototype.endOfStream;
    MediaSource.prototype.endOfStream = function (this: MediaSource, error?: EndOfStreamError) {
      log.push(`${at()} endOfStream`);
      return end.call(this, error);
    };
  });
});

interface Clip {
  id: string;
  started_at: string;
  duration_ms: number;
  playlist: string;
  page: string;
  views: number;
  by: string;
}

test("a viewer clips a live stream and its recording, and each clip plays from its own link", async ({
  page,
  browser,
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

  // The creator renames it; another viewer is offered no rename, and sees the new title.
  const clipUrl = page.url();
  await expect(page.locator("#clip-title")).toHaveText(`Clip by ${past.by}`);
  await page.locator("#clip-rename").click();
  await page.getByLabel("Title").fill("  The save  ");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#clip-title")).toHaveText("The save");
  await expect(page).toHaveTitle(/^The save by /);
  await page.reload();
  await expect(page.locator("#clip-title")).toHaveText("The save");
  await expect(page.locator("#clip-rename")).toBeVisible();
  const other = await (await browser.newContext()).newPage();
  await signUp(other, `other_${run}`);
  await other.goto(clipUrl);
  await expect(other.locator("#clip-title")).toHaveText("The save");
  await expect(other.locator("#clip-views")).toHaveText(/^[1-9]/);
  await expect(other.locator("#clip-rename")).toHaveCount(0);
  await other.close();
  const listed = await page.request.get(`/api/clips?channel=${stream}`);
  expect((await listed.json()).clips.map((c: { title?: string }) => c.title)).toContain("The save");

  // The page says where the clip came from and links to the broadcast at the clip's time.
  await expect(page.locator("#clip-channel")).toHaveText(stream.replace(/\.hang$/, ""));
  await expect(page.locator("#clip-by")).toHaveText(past.by);
  await expect(page.locator("#clip-date")).not.toBeEmpty();
  await expect(page.locator("#clip-views")).toHaveText(/^[1-9]/);
  // Copy link, by keyboard, puts the clip page's own address on the clipboard.
  const copy = page.getByRole("button", { name: /^(Copy link|Link copied)$/ });
  await copy.focus();
  await page.keyboard.press("Enter");
  await expect(copy).toHaveText("Link copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(page.url());
  expect(page.url()).toContain(`/clip.html?id=${past.id}`);
  const full = page.locator("#clip-broadcast");
  await expect(full).toHaveAttribute("href", new RegExp(`recording=${recording?.id}&t=1[12]$`));
  await full.click();
  await expect(page).toHaveURL(/\/\?broadcast=.*&recording=.*&t=1[12]/);
  const watching = page.locator("video");
  await expect(watching).toHaveJSProperty("videoWidth", 1280, { timeout: 30_000 });
  await expect
    .poll(() => watching.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 })
    .toBeGreaterThan(11);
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
  // play() settles only once it plays, so its promise is not awaited: a stall shows below.
  await video.evaluate((v: HTMLVideoElement) => {
    v.play().catch(() => {});
  });
  const stalled = await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.ended), { timeout: 15_000 })
    .toBe(true)
    .then(
      () => undefined,
      (error: Error) => error,
    );
  if (stalled) throw new Error(`${stalled.message}\n${await playerState(page, clip)}`);
  return { last };
}

/** The clip's media playlists and what the player buffered, for a failure message. */
async function playerState(page: Page, clip: Clip): Promise<string> {
  const playlists = [];
  for (const name of ["source", "audio"]) {
    const response = await page.request.get(
      clip.playlist.replace("index.m3u8", `${name}/index.m3u8`),
    );
    playlists.push(`${name}:\n${await response.text()}`);
  }
  const state = await page.evaluate(() => {
    const video = document.querySelector("video") as HTMLVideoElement;
    const ranges = (b: TimeRanges) =>
      [...Array(b.length).keys()]
        .map((i) => `${b.start(i).toFixed(3)}-${b.end(i).toFixed(3)}`)
        .join(", ");
    const { mse, hlsTest } = window as unknown as {
      mse: { log: string[]; sources: [string, SourceBuffer][] };
      hlsTest: { log: string[]; hls?: Record<string, unknown> };
    };
    const buffers = mse.sources.map(([kind, b]) => {
      try {
        return `${kind} ${ranges(b.buffered)}`;
      } catch {
        return `${kind} removed`;
      }
    });
    // Both stream controllers must reach the end of their playlist before hls.js ends the
    // MediaSource.
    const controllers = ["streamController", "audioStreamController"].map((name) => {
      const c = hlsTest.hls?.[name] as Record<string, unknown> | undefined;
      if (!c) return `${name} none`;
      const tracker = c.fragmentTracker as { endListFragments?: Record<string, unknown> };
      const ends = Object.entries(tracker?.endListFragments ?? {}).map(([type, e]) => {
        const entity = e as { buffered: boolean; range: Record<string, { partial: boolean }> };
        const partial = Object.entries(entity.range)
          .map(([k, r]) => `${k}${r.partial ? " partial" : ""}`)
          .join("/");
        return `${type} buffered ${entity.buffered} ${partial}`;
      });
      // What `_streamEnded` in hls.js's base-stream-controller.ts sees on each tick.
      type Info = { start: number; end: number; len: number; nextStart?: number };
      type Controller = {
        getMainFwdBufferInfo?: () => Info | null;
        getFwdBufferInfo: (b: unknown, type: string) => Info | null;
        getLevelDetails: () => { live: boolean; edge: number; fragments: unknown[] } | undefined;
        _streamEnded: (b: Info, d: unknown) => boolean;
        mediaBuffer: unknown;
        levels?: { details?: { live: boolean; edge: number } }[];
        trackId?: number;
      };
      const k = c as unknown as Controller;
      let checks: string;
      try {
        const info = k.getMainFwdBufferInfo
          ? k.getMainFwdBufferInfo()
          : k.getFwdBufferInfo(k.mediaBuffer, "audio");
        const details =
          k.trackId === undefined ? k.getLevelDetails() : k.levels?.[k.trackId]?.details;
        const ended = info && details ? k._streamEnded(info, details) : "n/a";
        checks = `info ${JSON.stringify(info && { ...info, buffered: undefined })}, edge ${details?.edge}, live ${details?.live}, streamEnded ${ended}`;
      } catch (error) {
        checks = `checks threw ${error}`;
      }
      const flags = [
        "altAudio",
        "audioOnly",
        "buffering",
        "switchingTrack",
        "bufferFlushed",
        "flushing",
        "lastCurrentTime",
        "nextLoadPosition",
        "startPosition",
        "loadingParts",
      ]
        .map(
          (f) =>
            `${f}=${((v) => (v && typeof v === "object" ? "object" : String(v)))((c as Record<string, unknown>)[f])}`,
        )
        .join(" ");
      return `${name} state ${c.state}, end lists: ${ends.join(", ") || "none"}; ${checks}; ${flags}`;
    });
    return [
      `at ${video.currentTime} of ${video.duration}, readyState ${video.readyState}, paused ${video.paused}`,
      `buffered ${ranges(video.buffered)}; ${buffers.join("; ")}`,
      ...controllers,
      ...mse.log.slice(-40),
      "hls.js:",
      ...hlsTest.log.slice(-400),
    ].join("\n");
  });
  return `${state}\n${playlists.join("\n")}`;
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

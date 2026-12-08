// A past broadcast end to end: a stream with the wall clock burned in is recorded by
// services/recorder to a local Garage while a viewer chats, ends, appears on its watch page
// with its duration, and plays and seeks as HLS VOD in hls.js with its chat replayed in step.
import type { ChildProcess } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { sinceBurned } from "./burned.ts";
import { expectPlaying } from "./player.ts";
import { publishBarcode, record, stop, stopAll } from "./recording.ts";
import { control } from "./stack.ts";

const children: ChildProcess[] = [];
test.use({ permissions: ["clipboard-read", "clipboard-write"] });
// Burned clock against the page's chat: the panel checks every 100 ms, and the capture clock
// runs up to about 0.3 s from the burned one (web/chat/README.md).
const TOLERANCE_MS = 500;

test.afterEach(() => stopAll(children));

test("a finished broadcast lists with its duration, and plays and seeks with its chat in step", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const run = unique();
  const stream = `vod${run}.hang`;
  const recorder = record(stream, children);
  const publisher = publishBarcode(stream, children);
  // Recording before anyone chats, so that every message falls inside the recording.
  await expect
    .poll(
      () => /\/source\/ <- .*\/audio\/ <- |\/audio\/ <- .*\/source\/ <- /s.test(recorder.log()),
      {
        timeout: 30_000,
        message: recorder.log(),
      },
    )
    .toBe(true);

  // A viewer watches it live and chats.
  await signUp(page, `vod_${run}`);
  await page.goto(`${control.webUrl}/?broadcast=${stream}`);
  await expect(page.locator("#chat-status")).toHaveText(`joined chat:${stream} as vod_${run}`);
  await expectPlaying(page, 1280, 720);
  const sent: { text: string; at: number }[] = [];
  for (const text of ["first", "second", "third"]) {
    await page.waitForTimeout(4_000);
    await page.getByLabel("Message").fill(`${text} ${run}`);
    await page.getByLabel("Message").press("Enter");
    const item = page.locator("#chat-log li", { hasText: `${text} ${run}` });
    await expect(item).toBeVisible({ timeout: 10_000 });
    sent.push({ text, at: Number(await item.getAttribute("data-received-at")) });
  }
  await page.waitForTimeout(4_000);
  publisher.kill("SIGINT");

  // Listed once the recorder marks it ended.
  let listed: { id: string; started_at: string; duration_ms: number; playlist: string }[] = [];
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`/api/vods?broadcast=${stream}`);
        listed = response.ok() ? (await response.json()).recordings : [];
        return listed.length;
      },
      { timeout: 60_000, intervals: [1_000], message: recorder.log() },
    )
    .toBe(1);
  const [recording] = listed;
  const started = Date.parse(recording.started_at);
  const ended = started + recording.duration_ms;
  console.log(
    `vod: recorded ${recording.duration_ms} ms from ${recording.started_at}; messages at ${sent.map((m) => m.at - started).join(", ")} ms`,
  );
  // About 20 s of broadcast, of which the recorder may miss the start.
  expect(recording.duration_ms).toBeGreaterThan(12_000);
  expect(recording.duration_ms).toBeLessThan(30_000);
  for (const message of sent) {
    expect(message.at).toBeGreaterThan(started);
    expect(message.at).toBeLessThan(ended);
  }

  // The playlists describe what the recorder stored.
  const master = await (await page.request.get(recording.playlist)).text();
  expect(master).toContain('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio"');
  expect(master).toMatch(/CODECS="avc[13]\.[0-9a-f]{6},mp4a\.40\.2",RESOLUTION=1280x720/);
  const media = await (
    await page.request.get(recording.playlist.replace("index.m3u8", "source/index.m3u8"))
  ).text();
  expect(media).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
  expect(media).toContain("#EXT-X-ENDLIST");
  expect(media).toContain(`#EXT-X-PROGRAM-DATE-TIME:${new Date(started).toISOString()}`);

  // The channel's videos tab lists it with its duration and the one view this test made by
  // fetching its playlist above.
  await page.goto(`${control.webUrl}/channel.html?name=${stream.replace(".hang", "")}&tab=videos`);
  const entry = page.locator(".channel-video");
  await expect(entry).toHaveCount(1);
  await expect(entry.locator(".duration")).toHaveText(minutesSeconds(recording.duration_ms));
  await expect(entry.locator(".views")).toHaveText("1 view");

  await entry.getByRole("link").first().click();
  await expect(page).toHaveURL(/\?broadcast=.*&recording=/);
  await expect(page.locator("#chat-status")).toHaveText(`3 messages in chat:${stream}`);
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("videoWidth", 1280, { timeout: 30_000 });
  await expect.poll(() => position(page)).toBeGreaterThan(1);

  // Playing from the start, each message shows when the picture reaches it.
  const fromStart = await sample(page, 60);
  check(fromStart, sent);

  // Seeking forwards shows what the picture passed; back, hides it again.
  for (const at of [sent[2].at + 2_000, sent[0].at - 2_000, sent[1].at + 1_000]) {
    const target = (at - started) / 1000;
    await video.evaluate((v: HTMLVideoElement, t) => {
      v.currentTime = t;
    }, target);
    await expect.poll(() => position(page)).toBeGreaterThan(target + 0.5);
    const samples = await sample(page, 30);
    check(samples, sent);
    // The picture after a seek is the one recorded at that time.
    const error = -sinceBurned(started + samples[0].position * 1000, samples[0].burned);
    console.log(`vod: seek to ${target.toFixed(1)} s shows the picture of ${error} ms later`);
    expect(Math.abs(error)).toBeLessThan(1_000);
  }

  // Share copies a link to the recording that starts where the picture is now.
  await video.evaluate((v: HTMLVideoElement) => v.pause());
  const shareAt = await position(page);
  // Its name changes to "Link copied" for a moment.
  const share = page.getByRole("button", { name: /^(Share|Link copied)$/ });
  await share.focus();
  await page.keyboard.press("Enter");
  await expect(share).toHaveText("Link copied");
  const shared = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(shared.pathname).toBe("/");
  expect(shared.searchParams.get("broadcast")).toBe(stream);
  expect(shared.searchParams.get("recording")).toBe(
    new URL(page.url()).searchParams.get("recording"),
  );
  expect(Math.abs(Number(shared.searchParams.get("t")) - shareAt)).toBeLessThan(1.5);

  // It ends on the recording's last picture, still dated.
  await video.evaluate((v: HTMLVideoElement) => {
    void v.play();
    v.currentTime = v.duration - 0.5;
  });
  await expect(video).toHaveJSProperty("ended", true, { timeout: 15_000 });
  await expect(page.locator("#chat-log li")).toHaveCount(3);
  await stop(recorder.child);
});

function minutesSeconds(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function position(page: Page): Promise<number> {
  return page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime);
}

interface Sample {
  burned: number;
  position: number;
  shown: number[];
}

/** Runs in the page: the burned clock of `count` frames, and which messages show beside each. */
function sample(page: Page, count: number): Promise<Sample[]> {
  return page.evaluate(
    async ({ module, count }) => {
      const { burnedClock }: typeof import("./burned.ts") = await import(module);
      const video = document.querySelector("video") as HTMLVideoElement;
      const read = burnedClock(video, 1280, 720);
      const samples: { burned: number; position: number; shown: number[] }[] = [];
      await new Promise<void>((resolve) => {
        const giveUp = setTimeout(resolve, 20_000);
        const onFrame = () => {
          const burned = read();
          if (burned !== undefined) {
            samples.push({
              burned,
              position: video.currentTime,
              shown: [...document.querySelectorAll<HTMLElement>("#chat-log li")].map((li) =>
                Number(li.dataset.receivedAt),
              ),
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
    },
    { module: "/e2e/burned.ts", count },
  );
}

/**
 * Each message shows beside a frame captured after it was received, and not beside one
 * captured before, outside the tolerance.
 */
function check(samples: Sample[], sent: { text: string; at: number }[]): void {
  expect(samples.length).toBeGreaterThan(10);
  for (const { burned, shown } of samples) {
    for (const { text, at } of sent) {
      const ahead = -sinceBurned(at, burned);
      if (Math.abs(ahead) < TOLERANCE_MS) continue;
      expect(shown.includes(at), `${text} at ${ahead} ms from the picture`).toBe(ahead > 0);
    }
  }
}

// Stage rooms end to end: a streamer makes an invite link, two guests open it in
// browsers of their own and join a local LiveKit, and each sees and hears the other.
// The guests' cameras are canvases with the wall clock burned in as a barcode (the
// layout burned.ts reads), so each guest measures the other's video delay. Their
// microphones are Chromium's fake device.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { control } from "./stack.ts";

declare global {
  interface Window {
    /** Delays in ms of each frame shown from the guest with this name. */
    stageDelays: Record<string, number[]>;
    measureStage: (name: string) => void;
  }
}

/** Replaces the camera with a canvas showing the wall clock, and adds the measurement. */
function fakeCamera() {
  const width = 1280;
  const height = 720;
  const strip = height / 18;
  const wrap = 2 ** 24;
  const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const stream = constraints?.audio
      ? await getUserMedia({ audio: constraints.audio })
      : new MediaStream();
    if (constraints?.video) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
      const draw = () => {
        const now = Date.now();
        ctx.fillStyle = `hsl(${(now / 20) % 360} 50% 30%)`;
        ctx.fillRect(0, 0, width, height - strip);
        const value = now % wrap;
        const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
        const word = (value | (check << 24)) >>> 0;
        for (let i = 0; i < 32; i++) {
          ctx.fillStyle = (word >>> i) & 1 ? "#fff" : "#000";
          ctx.fillRect((i * width) / 32, height - strip, width / 32, strip);
        }
        requestAnimationFrame(draw);
      };
      draw();
      for (const track of canvas.captureStream(30).getVideoTracks()) stream.addTrack(track);
    }
    return stream;
  };

  window.stageDelays = {};
  window.measureStage = (name) => {
    const caption = [...document.querySelectorAll("figure:not(.local) figcaption")].find((c) =>
      c.textContent?.startsWith(`${name} `),
    );
    const video = caption?.parentElement?.querySelector("video");
    if (!video) throw new Error(`no video from ${name}`);
    const delays: number[] = [];
    window.stageDelays[name] = delays;
    const row = new OffscreenCanvas(width, 1).getContext("2d", { willReadFrequently: true });
    if (!row) throw new Error("no 2d context");
    const tick = () => {
      const now = Date.now();
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      // One row through the middle of the strip, whatever size the received picture is.
      row.drawImage(video, 0, vh - vh / 36, vw, 1, 0, 0, width, 1);
      const pixels = row.getImageData(0, 0, width, 1).data;
      let word = 0;
      let clean = true;
      for (let i = 0; i < 32; i++) {
        const level = pixels[Math.floor(((i + 0.5) * width) / 32) * 4 + 1];
        if (level > 80 && level < 175) clean = false;
        if (level >= 175) word = (word | (1 << i)) >>> 0;
      }
      const value = word & 0xffffff;
      const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
      if (clean && check === word >>> 24) {
        delays.push(Math.round(((now % wrap) - value + wrap * 1.5) % wrap) - wrap / 2);
      }
      video.requestVideoFrameCallback(tick);
    };
    video.requestVideoFrameCallback(tick);
  };
}

async function guest(browser: Browser, invite: string, name: string): Promise<Page> {
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await context.newPage();
  await page.addInitScript(fakeCamera);
  await page.goto(invite);
  await expect(page.getByRole("status")).toHaveText("you are invited on stage");
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join with camera and microphone" }).click();
  await expect(page.getByRole("status")).toHaveText(/^on stage in /);
  return page;
}

/** Waits until the page plays video and audio from the participant whose tile has this caption. */
async function sees(page: Page, caption: string) {
  const tile = page.locator("figure:not(.local)", { hasText: caption });
  await expect(tile).toHaveCount(1);
  await expect
    .poll(() => tile.locator("video").evaluate((v: HTMLVideoElement) => v.videoWidth), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  await expect(tile.locator("audio")).toHaveCount(1);
}

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

test("a streamer invites two guests, who see each other within 300 ms", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const streamer = `st_${unique()}`;
  await signUp(page, streamer, "streamer");
  await page.goto(`${control.webUrl}/stage.html`);
  await expect(page.getByRole("status")).toHaveText(`signed in as ${streamer}`);
  await page.getByRole("button", { name: "Make an invite link" }).click();
  await expect(page.getByRole("status")).toHaveText(/^invite link made/);
  const invite = await page.getByLabel("Invite link").inputValue();
  expect(invite).toMatch(/\/stage\.html#invite=[\w-]{43}$/);

  // Without a valid invite there is no token, and LiveKit admits no one without one.
  const stranger = await browser.newContext();
  const refused = await stranger.newPage();
  await refused.goto(invite.replace(/=.*/, `=${"A".repeat(43)}`));
  await refused.getByLabel("Your name").fill("stranger");
  await refused.getByRole("button", { name: "Join with camera and microphone" }).click();
  await expect(refused.getByRole("status")).toHaveText(
    "this invite is unknown, revoked or expired",
  );
  await expect(refused.locator("figure")).toHaveCount(0);
  await stranger.close();

  const a = await guest(browser, invite, "guest_a");
  const b = await guest(browser, invite, "guest_b");
  await sees(a, "guest_b (guest)");
  await sees(b, "guest_a (guest)");

  // Let the encoders settle, then sample 10 s of frames each way.
  await a.waitForTimeout(3_000);
  await a.evaluate(() => window.measureStage("guest_b"));
  await b.evaluate(() => window.measureStage("guest_a"));
  await a.waitForTimeout(10_000);
  const result: Record<string, { frames: number; size: string; median: number; p95: number }> = {};
  for (const [direction, viewer, from] of [
    ["guest_a → guest_b", b, "guest_a"],
    ["guest_b → guest_a", a, "guest_b"],
  ] as const) {
    const delays = (await viewer.evaluate((name) => window.stageDelays[name], from)).sort(
      (x, y) => x - y,
    );
    // The tiles are small, so LiveKit's adaptive stream sends a low simulcast layer.
    const size = await viewer
      .locator("figure:not(.local)", { hasText: `${from} (guest)` })
      .locator("video")
      .evaluate((v: HTMLVideoElement) => `${v.videoWidth}x${v.videoHeight}`);
    result[direction] = {
      frames: delays.length,
      size,
      median: percentile(delays, 0.5),
      p95: percentile(delays, 0.95),
    };
  }
  console.log(`stage: guest-to-guest video delay, ms: ${JSON.stringify(result)}`);
  await testInfo.attach("guest-to-guest delay", {
    body: JSON.stringify(result, null, 2),
    contentType: "application/json",
  });
  for (const [direction, r] of Object.entries(result)) {
    // At least 10 frames a second came through; LiveKit sends the 640x360 layer at up to 20.
    expect(r.frames, direction).toBeGreaterThan(100);
    expect(r.median, direction).toBeLessThan(300);
  }

  // The streamer joins with Chromium's fake camera; both guests see them.
  await page.getByRole("button", { name: "Join my stage" }).click();
  await expect(page.getByRole("status")).toHaveText(`on stage in ${streamer.toLowerCase()}`);
  await sees(a, `${streamer} (streamer)`);
  await sees(b, `${streamer} (streamer)`);
  await expect(page.locator("figure:not(.local)")).toHaveCount(2);

  // Revoking the link stops new guests; the ones on stage stay.
  await page.getByRole("button", { name: "Revoke invite links" }).click();
  await expect(page.getByRole("status")).toHaveText("invite links revoked");
  const late = await page.request.post(`${control.webUrl}/api/stage/join`, {
    data: { invite: new URL(invite).hash.slice("#invite=".length), name: "late" },
  });
  expect(late.status()).toBe(403);
  await expect(a.locator("figure:not(.local)")).toHaveCount(2);

  await a.getByRole("button", { name: "Leave" }).click();
  await expect(a.getByRole("status")).toHaveText("left the stage");
  await expect(b.locator("figure:not(.local)")).toHaveCount(1);
});

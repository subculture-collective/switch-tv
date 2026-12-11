// Stage guests for the e2e tests: browsers that join a Stage room on an invite link,
// with a canvas for a camera. The canvas shows the wall clock as a barcode (the layout
// burned.ts reads), so a viewer can measure each guest's video delay. Their
// microphones are Chromium's fake device, so the browser needs
// --use-fake-device-for-media-stream (playwright.config.ts).
import { type Browser, expect, type Page } from "@playwright/test";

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

export async function guest(browser: Browser, invite: string, name: string): Promise<Page> {
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await context.newPage();
  await page.addInitScript(fakeCamera);
  await page.goto(invite);
  await expect(page.getByRole("status")).toHaveText("you are invited on stage");
  // The invite leaves the address, which analytics records, and the page keeps it for a reload.
  expect(new URL(page.url()).hash).toBe("");
  await page.reload();
  await expect(page.getByRole("status")).toHaveText("you are invited on stage");
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join with camera and microphone" }).click();
  await expect(page.getByRole("status")).toHaveText(/^on stage in /);
  return page;
}

/** Waits until the page plays video and audio from the participant whose tile has this caption. */
export async function sees(page: Page, caption: string) {
  const tile = page.locator("figure:not(.local)", { hasText: caption });
  await expect(tile).toHaveCount(1);
  await expect
    .poll(() => tile.locator("video").evaluate((v: HTMLVideoElement) => v.videoWidth), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  await expect(tile.locator("audio")).toHaveCount(1);
}

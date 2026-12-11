// When the watch page holds chat back and when it does not, on the test pattern.
// wallclock.spec.ts compares the display time with a clock burned into the video.
import { expect, type Page, test } from "@playwright/test";
import { MAX_HOLD_MS } from "../chat/hold.ts";
import { signUp, unique } from "./accounts.ts";
import { expectPlaying } from "./player.ts";
import { control } from "./stack.ts";

/** Signs up a new account and opens the watch page with it, so the page can send. */
async function watch(page: Page, broadcast: string, name: string): Promise<void> {
  await signUp(page, name);
  await page.goto(`${control.webUrl}/?broadcast=${broadcast}`);
  await expect(page.locator("#chat-status")).toHaveText(`joined chat:${broadcast} as ${name}`);
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("Message").fill(text);
  await page.getByLabel("Message").press("Enter");
}

const message = (page: Page, text: string) => page.locator("#chat-log li", { hasText: text });

test("with no video, the watch page shows messages at once", async ({ page }) => {
  const run = unique();
  const tag = `no-video-${run}`;
  await watch(page, `${tag}.hang`, `novideo_${run}`);
  await send(page, tag);
  await expect(message(page, tag)).toBeVisible({ timeout: 1000 });
});

test("a paused picture holds new messages until play, or until the cap", async ({ page }) => {
  const run = unique();
  const tag = `paused-${run}`;
  await watch(page, "test.hang", `paused_${run}`);
  await expectPlaying(page, 1280, 720);
  await send(page, `${tag} playing`);
  await expect(message(page, `${tag} playing`)).toBeVisible({ timeout: 5000 });

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await send(page, `${tag} resumed`);
  await page.waitForTimeout(3000);
  await expect(message(page, `${tag} resumed`)).toHaveCount(0);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(message(page, `${tag} resumed`)).toBeVisible({ timeout: 5000 });

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  const sent = Date.now();
  await send(page, `${tag} capped`);
  await expect(message(page, `${tag} capped`)).toBeVisible({ timeout: MAX_HOLD_MS + 5000 });
  const held = Date.now() - sent;
  console.log(`chat sync: paused, shown ${held} ms after sending`);
  expect(held).toBeGreaterThanOrEqual(MAX_HOLD_MS);
  expect(held).toBeLessThan(MAX_HOLD_MS + 2000);
});

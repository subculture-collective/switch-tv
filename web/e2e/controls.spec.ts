// The control bar over the picture (#163): labelled buttons, clicking the picture, the
// keyboard, the bar fading while the pointer rests, picture in picture and full screen.
import { expect, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { control } from "./stack.ts";

test("the bar's controls, the picture and the keyboard drive the player", async ({ page }) => {
  await page.goto("/");
  const status = page.locator("#status");
  const bar = page.getByRole("toolbar", { name: "Player controls" });
  const live = page.locator(".player-live");
  await expect(status).toHaveText(/behind live$/, { timeout: 30_000 });
  await expect(live).toHaveAttribute("data-live", "true");

  // Clicking the picture pauses and plays.
  await page.locator("#player").click();
  await expect(status).toHaveText(/· paused$/);
  await expect(bar.getByRole("button", { name: "Play" })).toBeVisible();
  await expect(live).not.toHaveAttribute("data-live");
  await page.keyboard.press("k");
  await expect(status).toHaveText(/behind live$/);
  await page.keyboard.press(" ");
  await expect(status).toHaveText(/· paused$/);
  await bar.getByRole("button", { name: "Play" }).click();
  await expect(status).toHaveText(/behind live$/);

  // m mutes and unmutes; the arrows move the volume.
  const volume = bar.getByRole("slider", { name: "Volume" });
  await expect(volume).toHaveValue("0");
  await page.keyboard.press("m");
  await expect(bar.getByRole("button", { name: "Mute" })).toBeVisible();
  await expect(volume).toHaveValue("1");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(volume).toHaveValue("0.9");
  await page.keyboard.press("ArrowUp");
  await expect(volume).toHaveValue("0.95");
  await page.keyboard.press("m");
  await expect(bar.getByRole("button", { name: "Unmute" })).toBeVisible();

  // Every control in the bar has a name.
  for (const button of await bar.getByRole("button").all()) {
    await expect(button).toHaveAccessibleName(/\S/);
  }
});

test("typing in chat does not drive the player", async ({ page }) => {
  await page.goto("/");
  const status = page.locator("#status");
  await expect(status).toHaveText(/behind live$/, { timeout: 30_000 });
  // A guest's chat has no box, so type into one made for the test.
  await page.evaluate(() => {
    const field = document.createElement("input");
    field.id = "typing";
    document.body.append(field);
  });
  await page.locator("#typing").pressSequentially("k m f");
  await expect(status).toHaveText(/behind live$/);
  await expect(page.getByRole("button", { name: "Unmute" })).toBeVisible();
});

test("the bar fades while the pointer rests and the stream plays", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toHaveText(/behind live$/, { timeout: 30_000 });
  const frame = page.locator(".player-frame");
  await page.locator("#player").hover();
  await expect(frame).not.toHaveAttribute("data-idle");
  await expect(frame).toHaveAttribute("data-idle", "true", { timeout: 5_000 });
  await page.mouse.move(20, 20);
  await page.locator("#player").hover({ position: { x: 30, y: 30 } });
  await expect(frame).not.toHaveAttribute("data-idle");
  // Paused, the bar stays.
  await page.keyboard.press("k");
  await page.waitForTimeout(3_500);
  await expect(frame).not.toHaveAttribute("data-idle");
});

test("touch taps show controls and double taps seek", async ({ browser }) => {
  const context = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 360, height: 800 },
  });
  const page = await context.newPage();
  await page.goto("/");
  await expect(page.locator("#status")).toHaveText(/behind live$/, { timeout: 30_000 });
  const frame = page.locator(".player-frame");
  await page.locator("#player").tap();
  await expect(frame).not.toHaveAttribute("data-idle");
  // Above the bar, which covers the bottom of a phone's picture.
  await page.locator("#player").tap({ position: { x: 40, y: 60 } });
  await page.waitForTimeout(150);
  await page.locator("#player").tap({ position: { x: 40, y: 60 } });
  await expect(page.getByRole("toolbar", { name: "Player controls" })).toBeVisible();
  await context.close();
});

test("full screen and picture in picture", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toHaveText(/behind live$/, { timeout: 30_000 });
  const bar = page.getByRole("toolbar", { name: "Player controls" });

  await bar.getByRole("button", { name: "Full screen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.className))
    .toBe("player-frame");
  await page.keyboard.press("f");
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();

  await bar.getByRole("button", { name: "Picture in picture" }).click();
  await expect(bar.getByRole("button", { name: "Leave picture in picture" })).toBeVisible();
  expect(await page.evaluate(() => document.pictureInPictureElement?.tagName)).toBe("VIDEO");
  await page.keyboard.press("i");
  await expect(bar.getByRole("button", { name: "Picture in picture" })).toBeVisible();
});

test("keys pressed in the chat's picker leave the player alone", async ({ page }) => {
  await signUp(page, `viewer_${unique()}`);
  await page.goto(`${control.webUrl}/`);
  await expect(page.locator("#status")).toHaveText(/behind live$/, { timeout: 30_000 });
  await page.keyboard.press("m");
  const bar = page.getByRole("toolbar", { name: "Player controls" });
  const volume = bar.getByRole("slider", { name: "Volume" });
  await expect(volume).toHaveValue("1");
  await page.getByRole("button", { name: "Emoji and emotes" }).click();
  const picker = page.getByRole("dialog", { name: "Emoji and emotes" });
  await expect(picker.locator(".chat-pick").first()).toBeVisible();
  for (let n = 0; n < 3; n++) await page.keyboard.press("ArrowDown");
  await expect(picker.locator(".chat-pick:focus")).toHaveCount(1);
  await page.keyboard.press("m");
  await expect(volume).toHaveValue("1");
});

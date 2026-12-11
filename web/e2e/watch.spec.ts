import { expect, test } from "@playwright/test";
import { signedInFollows } from "./follows.ts";
import { expectPlaying } from "./player.ts";

test("the watch page plays the test broadcast", async ({ page }) => {
  await page.goto("/");
  await expectPlaying(page, 1280, 720);
});

test("the watch page has a Follow button that follows at once", async ({ page }) => {
  const follows = await signedInFollows(page, []);
  await page.goto("/");
  const follow = page.getByRole("button", { name: /^Follow \S+/ });
  await expect(follow).toBeVisible();
  await follow.click();
  await expect(page.getByRole("button", { name: /^Following \S+/ })).toBeVisible();
  await expect.poll(() => follows.calls.length).toBe(1);
  expect(follows.calls[0]).toMatch(/^PUT /);
});

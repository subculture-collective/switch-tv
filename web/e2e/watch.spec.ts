import { test } from "@playwright/test";
import { expectPlaying } from "./player.ts";

test("the watch page plays the test broadcast", async ({ page }) => {
  await page.goto("/");
  await expectPlaying(page, 1280, 720);
});

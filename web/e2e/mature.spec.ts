// The confirmation before a mature stream plays (#263): a channel that is not mature shows the
// player at once; once the streamer marks it mature the watch page asks first, plays nothing
// until the viewer confirms, and does not ask again in the same browser session.
import { expect, test } from "@playwright/test";
import { unique } from "./accounts.ts";
import { control } from "./stack.ts";
import { signUpStreamer } from "./streamer.ts";

test("a mature stream asks before it plays", async ({ page }) => {
  const name = `mature_${unique()}`;
  const channel = name.toLowerCase();
  await signUpStreamer(page, name);

  // Not marked mature: the player is there at once.
  await page.goto(`/?broadcast=${channel}.hang`);
  await expect(page.locator(".player-frame")).toBeVisible();
  await expect(page.getByRole("region", { name: "Mature stream" })).toBeHidden();

  // The streamer marks it mature.
  await page.goto(control.accountUrl);
  const form = page
    .getByRole("region", { name: "Stream and channel" })
    .getByRole("form", { name: "Stream and channel" });
  await form.getByLabel(/Mature/).check();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByText("Saved")).toBeVisible();

  // Now the page asks, and there is no picture to play.
  await page.goto(`/?broadcast=${channel}.hang`);
  const gate = page.getByRole("region", { name: "Mature stream" });
  await expect(gate.getByRole("heading", { name: "This stream is for adults" })).toBeVisible();
  await expect(page.locator(".player-frame")).toHaveCount(0);
  await expect(page.locator("video")).toHaveCount(0);

  await gate.getByRole("button", { name: "Start watching" }).click();
  await expect(gate).toBeHidden();
  await expect(page.locator(".player-frame")).toBeVisible();

  // The choice lasts for the session, across a reload.
  await page.reload();
  await expect(page.locator(".player-frame")).toBeVisible();
  await expect(gate).toBeHidden();

  // A new session asks again.
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await expect(gate).toBeVisible();
});

// Viewer preferences (#264): set on the account page, kept in the browser, applied on the next
// page load. Browse and search answers are stubbed so no stream has to be live.
import { expect, type Page, test } from "@playwright/test";
import { unique } from "./accounts.ts";
import { control } from "./stack.ts";
import { signUpStreamer } from "./streamer.ts";

const stream = (name: string, mature: boolean) => ({
  name,
  broadcast: `${name}.hang`,
  viewers: 3,
  started_at: "2026-01-01T00:00:00Z",
  title: "",
  category: "",
  tags: [],
  language: "",
  mature,
});

async function stub(page: Page) {
  await page.route("**/api/directory", (route) =>
    route.fulfill({ json: { channels: [stream("plainone", false), stream("adultone", true)] } }),
  );
  await page.route("**/api/search?*", (route) =>
    route.fulfill({
      json: {
        query: "one",
        suggestions: [],
        channels: [
          { name: "plainone", broadcast: "plainone.hang", live: true, viewers: 3 },
          { name: "adultone", broadcast: "adultone.hang", live: true, viewers: 3 },
        ],
        live: [stream("plainone", false), stream("adultone", true)],
        categories: [],
        clips: [],
      },
    }),
  );
}

test("preferences are kept and applied on the next load", async ({ page }) => {
  // The dev server's origin, which is also the watch page's: storage is per origin.
  await page.goto("/account.html");
  const panel = page.getByRole("region", { name: "Viewing preferences" });
  await panel.getByLabel("Colour theme").selectOption("violet");
  await panel.getByLabel("Starting quality").selectOption("720");
  await panel.getByLabel(/Show captions/).check();
  await panel.getByLabel(/theater mode/).check();
  await panel.getByLabel("Mature streams").selectOption("hide");

  // The theme applies at once, and the header's picker follows.
  await expect(page.locator("html")).toHaveAttribute("data-theme", "violet");
  await expect(page.getByRole("button", { name: "Violet" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // A reload shows the same choices.
  await page.reload();
  await expect(panel.getByLabel("Colour theme")).toHaveValue("violet");
  await expect(panel.getByLabel("Starting quality")).toHaveValue("720");
  await expect(panel.getByLabel(/Show captions/)).toBeChecked();
  await expect(panel.getByLabel(/theater mode/)).toBeChecked();
  await expect(panel.getByLabel("Mature streams")).toHaveValue("hide");

  // The watch page opens in theater mode.
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Leave theater mode" })).toBeAttached();
  await expect(page.locator(".shell-bar")).toBeHidden();
});

test("hiding mature streams leaves them out of browse and search", async ({ page }) => {
  await stub(page);
  await page.goto("/directory.html");
  const cards = page.getByRole("main").getByRole("listitem");
  await expect(cards.filter({ hasText: "adultone" })).toHaveCount(1);

  await page.evaluate(() => localStorage.setItem("zaal-mature", '"hide"'));
  await page.reload();
  await expect(cards.filter({ hasText: "plainone" })).toHaveCount(1);
  await expect(cards.filter({ hasText: "adultone" })).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("1 live now");

  await page.goto("/search.html?q=one&tab=live");
  await expect(page.getByRole("main").getByText("plainone").first()).toBeVisible();
  await expect(page.getByRole("main").getByText("adultone")).toHaveCount(0);

  await page.evaluate(() => localStorage.setItem("zaal-mature", '"ask"'));
  await page.reload();
  await expect(page.getByRole("main").getByText("adultone").first()).toBeVisible();
});

test("playing mature streams without asking skips the confirmation", async ({ page }) => {
  const name = `prefs_${unique()}`;
  const channel = name.toLowerCase();
  await signUpStreamer(page, name);
  await page.goto(control.accountUrl);
  const form = page
    .getByRole("region", { name: "Stream and channel" })
    .getByRole("form", { name: "Stream and channel" });
  await form.getByLabel(/Mature/).check();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByText("Saved")).toBeVisible();

  await page.goto(`/?broadcast=${channel}.hang`);
  const gate = page.getByRole("region", { name: "Mature stream" });
  await expect(gate).toBeVisible();

  await page.goto(control.accountUrl);
  await page
    .getByRole("region", { name: "Viewing preferences" })
    .getByLabel("Mature streams")
    .selectOption("show");
  await page.goto(`/?broadcast=${channel}.hang`);
  await expect(page.locator(".player-frame")).toBeVisible();
  await expect(gate).toBeHidden();
});

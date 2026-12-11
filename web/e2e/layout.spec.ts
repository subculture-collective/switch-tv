// The watch page's layout (#172): live channels on the left, the video with the channel's row
// under it, chat in a column on the right whose width the viewer sets, theater mode, and one
// column on a phone. With SCREENSHOTS set to a folder, it also saves the page in each theme.
import { expect, type Page, test } from "@playwright/test";

const playing = async (page: Page) =>
  expect(page.locator("#status")).toHaveText(/behind live$/, { timeout: 30_000 });

test("desktop: channels, video and chat side by side; chat width and collapse are kept", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await playing(page);
  const rail = page.getByRole("navigation", { name: "Live channels" });
  const video = page.locator(".player-frame");
  const chat = page.getByRole("complementary", { name: "Stream chat" });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("test");

  const [r, v, c] = await Promise.all([rail, video, chat].map((part) => part.boundingBox()));
  expect(r && v && c).toBeTruthy();
  if (!r || !v || !c) return;
  expect(r.x + r.width).toBeLessThanOrEqual(v.x + 1);
  expect(v.x + v.width).toBeLessThanOrEqual(c.x + 1);
  expect(c.height).toBeGreaterThan(700);

  // The handle sets chat's width with the keys and by dragging, and the width is kept.
  const handle = page.getByRole("separator", { name: "Chat width" });
  await expect(handle).toHaveAttribute("aria-valuenow", "340");
  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(handle).toHaveAttribute("aria-valuenow", "380");
  const box = await handle.boundingBox();
  if (!box) throw new Error("no handle");
  await page.mouse.move(box.x + box.width / 2, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 100, box.y + 300, { steps: 5 });
  await page.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "480");
  expect(Math.round((await page.locator(".watch-chat-slot").boundingBox())?.width ?? 0)).toBe(480);
  await page.reload();
  await expect(handle).toHaveAttribute("aria-valuenow", "480");

  // Collapsing chat gives the video the width, and stays collapsed after a reload.
  const before = (await video.boundingBox())?.width ?? 0;
  await page.getByRole("button", { name: "Collapse chat" }).click();
  await expect(chat).toBeHidden();
  expect((await video.boundingBox())?.width ?? 0).toBeGreaterThan(before + 400);
  await page.reload();
  await expect(chat).toBeHidden();
  await page.getByRole("button", { name: "Expand chat" }).click();
  await expect(chat).toBeVisible();

  // The channel list opens to names.
  await page.getByRole("button", { name: "Expand the channel list" }).click();
  await expect(rail.getByRole("heading", { name: "Live channels" })).toBeVisible();
});

test("chat settings open from the chat header and are kept", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const chat = page.getByRole("complementary", { name: "Stream chat" });
  await chat.getByRole("button", { name: "Chat settings" }).click();
  const menu = chat.getByRole("dialog", { name: "Chat settings" });
  await expect(menu).toBeVisible();
  // The panel opens under the header and inside the column.
  const [column, panel] = await Promise.all([chat.boundingBox(), menu.boundingBox()]);
  expect(column && panel).toBeTruthy();
  if (!column || !panel) return;
  expect(panel.x).toBeGreaterThanOrEqual(column.x);
  expect(panel.x + panel.width).toBeLessThanOrEqual(column.x + column.width + 1);
  await menu.getByLabel("Compact rows").check();
  await page.reload();
  await expect(page.locator("#chat-log")).toHaveClass(/compact/);
});

test("theater mode fills the window with the video beside chat", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await playing(page);
  await page.keyboard.press("t");
  await expect(page.locator(".shell-bar")).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Live channels" })).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Stream chat" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Leave theater mode" })).toBeAttached();
  await page.keyboard.press("t");
  await expect(page.locator(".shell-bar")).toBeVisible();
});

test("phone: one column with chat under the video and no sideways scroll", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/");
  await playing(page);
  const video = await page.locator(".player-frame").boundingBox();
  const chat = await page.getByRole("complementary", { name: "Stream chat" }).boundingBox();
  expect(video && chat).toBeTruthy();
  if (!video || !chat) return;
  expect(chat.y).toBeGreaterThanOrEqual(video.y + video.height);
  // Chat follows the channel's row directly, and the header keeps to one row.
  const row = await page.getByRole("region", { name: "Channel" }).boundingBox();
  expect(row && Math.abs(chat.y - (row.y + row.height))).toBeLessThan(2);
  expect((await page.locator(".shell-bar").boundingBox())?.height ?? 0).toBeLessThan(70);
  await page.getByRole("combobox", { name: "Theme" }).selectOption("dark");
  await expect(page.locator(":root")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

test("screenshots in each theme", async ({ page }) => {
  const folder = process.env.SCREENSHOTS;
  test.skip(!folder, "SCREENSHOTS is not set");
  for (const [width, height, size] of [
    [1440, 900, "desktop"],
    [390, 844, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const theme of ["light", "dark", "violet"]) {
      await page.addInitScript((choice) => localStorage.setItem("zaal-theme", choice), theme);
      await page.goto("/");
      await playing(page);
      await page.waitForTimeout(3_500);
      await page.screenshot({ path: `${folder}/watch-${size}-${theme}.png` });
    }
  }
});

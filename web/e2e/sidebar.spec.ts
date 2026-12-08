// The left sidebar (#240) on the directory and channel pages: Home, Browse and the live channels,
// icons alone when collapsed, the choice kept across a reload, and none on a phone. The watch
// page keeps its own channel rail. The directory is answered by the test, so no stream is needed.
import { expect, type Page, test } from "@playwright/test";

async function answer(page: Page): Promise<void> {
  await page.route("**/api/directory", (route) =>
    route.fulfill({
      json: { channels: [{ name: "Alice", broadcast: "alice.hang", viewers: 3 }] },
    }),
  );
}

test("lists Home, Browse and the live channels, and collapses to icons for good", async ({
  page,
}) => {
  await answer(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/directory.html");
  const side = page.getByRole("navigation", { name: "Sidebar" });
  await expect(side.getByRole("link", { name: "Home" })).toBeVisible();
  await expect(side.getByRole("link", { name: "Browse" })).toHaveAttribute("aria-current", "page");
  const alice = side.getByRole("link", { name: "Alice" });
  await expect(alice).toHaveAttribute("href", "/?broadcast=alice.hang");
  await expect(side.getByRole("heading", { name: "Live channels" })).toBeVisible();
  const open = (await side.boundingBox())?.width ?? 0;
  expect(open).toBeGreaterThan(200);

  await side.getByRole("button", { name: "Collapse the sidebar" }).click();
  await expect(side.getByRole("button", { name: "Expand the sidebar" })).toBeVisible();
  await expect(side.locator(".side-name")).toHaveCount(0);
  expect((await side.boundingBox())?.width ?? 0).toBeLessThan(80);
  // Each link keeps its name for a screen reader.
  await expect(side.getByRole("link", { name: "Browse" })).toBeVisible();
  await expect(alice).toBeVisible();

  await page.reload();
  await expect(side.getByRole("button", { name: "Expand the sidebar" })).toBeVisible();
  expect((await side.boundingBox())?.width ?? 0).toBeLessThan(80);
  await side.getByRole("button", { name: "Expand the sidebar" }).click();
  await expect(side.locator(".side-name").first()).toBeVisible();
});

test("the channel page has it, and it follows the same choice", async ({ page }) => {
  await answer(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/directory.html");
  const side = page.getByRole("navigation", { name: "Sidebar" });
  await side.getByRole("button", { name: "Collapse the sidebar" }).click();
  await page.goto("/channel.html?name=alice");
  await expect(side.getByRole("button", { name: "Expand the sidebar" })).toBeVisible();
});

test("a phone keeps the compact page with no sidebar", async ({ page }) => {
  await answer(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/directory.html");
  await expect(page.getByRole("heading", { name: "Live channels", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Sidebar" })).toBeHidden();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test("the watch page has its own rail and no sidebar", async ({ page }) => {
  await answer(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Live channels" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Sidebar" })).toHaveCount(0);
});

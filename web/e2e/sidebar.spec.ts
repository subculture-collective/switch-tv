// The left sidebar (#240) on the directory and channel pages: Home, Browse and the live channels,
// icons alone when collapsed, the choice kept across a reload, and none on a phone. The watch
// page keeps its own channel rail. The directory is answered by the test, so no stream is needed.
import { expect, type Page, test } from "@playwright/test";
import { followed, signedInFollows } from "./follows.ts";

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

// Signed in, the sidebar lists the channels the viewer follows instead (#252).
test("signed in, it lists the followed channels, live first, and a channel that goes live moves up", async ({
  page,
}) => {
  await answer(page);
  const follows = await signedInFollows(page, [
    followed("Alice", { live: true, viewers: 3, category: "Chess" }),
    followed("Bob", { last_live_at: "2026-12-01T10:00:00Z" }),
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/directory.html");
  const side = page.getByRole("navigation", { name: "Sidebar" });
  await expect(side.getByRole("heading", { name: "Following" })).toBeVisible();
  const list = side.getByRole("list", { name: "Followed channels in the sidebar" });
  const entries = list.getByRole("link");
  await expect(entries).toHaveCount(2);
  await expect(entries.first()).toContainText("Alice");
  await expect(entries.first()).toContainText("Chess");
  await expect(entries.first()).toContainText("3");
  await expect(entries.first()).toHaveAttribute("href", "/?broadcast=alice.hang");
  await expect(entries.last()).toHaveAttribute("href", "/channel.html?name=bob");
  // The live channels are not listed under their own heading.
  await expect(side.getByRole("heading", { name: "Live channels" })).toHaveCount(0);

  // Within one refresh (10 s) Bob goes live with more viewers than Alice; the control plane
  // lists the most watched first.
  follows.list = [
    followed("Bob", { live: true, viewers: 9, category: "Jazz" }),
    followed("Alice", { live: true, viewers: 3, category: "Chess" }),
  ];
  await expect(entries.first()).toContainText("Bob", { timeout: 15_000 });
  await expect(entries.first()).toContainText("Jazz");

  // It collapses with the sidebar, and each link keeps its name.
  await side.getByRole("button", { name: "Collapse the sidebar" }).click();
  await expect(list.locator(".side-name")).toHaveCount(0);
  await expect(list.getByRole("link", { name: /Bob/ })).toBeVisible();
});

test("signed in with no follows, it says how to follow", async ({ page }) => {
  await answer(page);
  await signedInFollows(page, []);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/directory.html");
  await expect(page.getByRole("navigation", { name: "Sidebar" })).toContainText(
    "Follow a channel to see it here",
  );
});

// The top bar's search field (#234): on every React page, it sends the term to the search page.
import { expect, test } from "@playwright/test";

for (const path of ["/directory.html", "/account.html", "/search.html"]) {
  test(`search field on ${path} goes to the search page by keyboard`, async ({ page }) => {
    await page.goto(path);
    const field = page.getByRole("searchbox", { name: "Search Zaal" });
    await expect(field).toBeVisible();
    await field.focus();
    await page.keyboard.type("jazz & more");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/search\.html\?q=jazz\+%26\+more$/);
    await expect(page.getByTestId("search-term")).toHaveText("jazz & more");
    await expect(page.getByRole("searchbox", { name: "Search Zaal" })).toBeVisible();
  });
}

test("search field on the watch page and on a phone keeps the header to one row", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/");
  const field = page.getByRole("searchbox", { name: "Search Zaal" });
  await expect(field).toBeVisible();
  expect((await page.locator(".shell-bar").boundingBox())?.height ?? 0).toBeLessThan(70);
});

// The results page (#243), with GET /api/search answered from the test: the groups, tabs and
// keyboard. The API itself is tested in control/directory.
const found = {
  query: "al",
  suggestions: ["alice"],
  channels: ["alice", "alan", "alma", "alba", "alex"].map((name) => ({
    name,
    broadcast: `${name}.hang`,
    live: name === "alice",
    viewers: name === "alice" ? 2 : 0,
  })),
  live: [{ name: "alice", broadcast: "alice.hang", viewers: 2 }],
  categories: [],
  clips: [
    { id: "c1", broadcast: "alice.hang", by: "dave", duration_ms: 65000, page: "/clip.html?id=c1" },
  ],
};
const empty = { ...found, suggestions: [], channels: [], live: [], clips: [] };

test("results are grouped, with show more per group and a tab per type", async ({ page }) => {
  await page.route("**/api/search?*", (route) => route.fulfill({ json: found }));
  await page.goto("/search.html?q=al");
  const channels = page.getByRole("region", { name: "Channels" });
  await expect(channels.getByRole("listitem")).toHaveCount(3);
  await page.getByRole("button", { name: /Show more channels/ }).click();
  await expect(channels.getByRole("listitem")).toHaveCount(5);
  await expect(page.getByRole("region", { name: "Clips" }).getByRole("listitem")).toHaveCount(1);

  await page.getByRole("tab", { name: /^Live/ }).click();
  await expect(page).toHaveURL(/tab=live$/);
  await expect(page.getByRole("region", { name: "Channels" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Live now" })).toBeVisible();
  await page.getByRole("tab", { name: "Videos" }).click();
  await expect(page.getByText("Searching past broadcasts is not available yet.")).toBeVisible();
});

test("a term with no results says so and lists related searches", async ({ page }) => {
  await page.route("**/api/search?*", (route) => route.fulfill({ json: empty }));
  await page.route("**/api/directory", (route) =>
    route.fulfill({
      json: { channels: [{ name: "alice", broadcast: "alice.hang", viewers: 1 }] },
    }),
  );
  await page.goto("/search.html?q=zzzz");
  await expect(page.getByTestId("search-empty")).toContainText("Nothing matches zzzz");
  const related = page.getByRole("list", { name: "Related searches" });
  await related.getByRole("link", { name: "alice" }).click();
  await expect(page).toHaveURL(/\/search\.html\?q=alice$/);
});

test("Tab reaches the tabs, and Enter opens the first result", async ({ page }) => {
  await page.route("**/api/search?*", (route) => route.fulfill({ json: found }));
  await page.goto("/search.html?q=al");
  await expect(page.getByRole("region", { name: "Channels" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search Zaal" }).focus();
  const all = page.getByRole("tab", { name: "All" });
  for (let i = 0; i < 12 && !(await all.evaluate((e) => e === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(all).toBeFocused();
  await all.blur();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/channel.html?name=alice");
});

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

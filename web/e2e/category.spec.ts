// A category's page (#242): live, videos and clips tabs that keep their place in the URL, and the
// links to it from browse cards and search results. The API is answered by the test.
import { expect, type Page, test } from "@playwright/test";

const channels = [
  { name: "Alice", broadcast: "alice.hang", viewers: 5, category: "Just Chatting" },
  { name: "Bob", broadcast: "bob.hang", viewers: 3, category: "just  chatting" },
  { name: "Carol", broadcast: "carol.hang", viewers: 9, category: "Chess" },
].map((c, i) => ({
  ...c,
  started_at: new Date(Date.UTC(2026, 11, 8, 10, i)).toISOString(),
  title: "",
  tags: [],
  language: "",
  mature: false,
}));

async function answer(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route("**/api/directory", (route) => route.fulfill({ json: { channels } }));
  await page.route("**/api/vods?*", (route) => {
    asked.push(new URL(route.request().url()).search);
    return route.fulfill({
      json: {
        recordings: [
          {
            id: "20261201T100000Z",
            broadcast: "alice.hang",
            started_at: "2026-12-01T10:00:00Z",
            duration_ms: 65_000,
            playlist: "",
            views: 2,
            title: "Morning talk",
            category: "Just Chatting",
          },
        ],
      },
    });
  });
  return asked;
}

test("the live tab is the default, with the category's channels and their viewers", async ({
  page,
}) => {
  await answer(page);
  await page.goto("/category.html?name=just-chatting");
  await expect(page.getByRole("heading", { name: "Just Chatting" })).toBeVisible();
  await expect(page.getByTestId("category-viewers")).toContainText("8 viewers");
  await expect(page.getByTestId("category-viewers")).toContainText("2 live channels");
  await expect(page.getByRole("link", { name: "Live", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const names = page.locator(".cards .card .channel");
  await expect(names).toHaveText(["Alice", "Bob"]);
  await page.getByRole("link", { name: "Recent" }).click();
  await expect(page).toHaveURL("/category.html?name=just-chatting&sort=recent");
  await expect(names).toHaveText(["Bob", "Alice"]);
  await page.reload();
  await expect(names).toHaveText(["Bob", "Alice"]);
  await expect(page.getByRole("button", { name: "Follow" })).toBeDisabled();
});

test("the videos tab lists past broadcasts of the category, and clips is a placeholder", async ({
  page,
}) => {
  const asked = await answer(page);
  await page.goto("/category.html?name=Just+Chatting");
  await page.getByRole("link", { name: "Videos" }).click();
  await expect(page).toHaveURL("/category.html?name=just-chatting&tab=videos");
  const video = page.getByRole("list", { name: "Past broadcasts" }).getByRole("listitem");
  await expect(video).toContainText("Morning talk");
  await expect(video).toContainText("1:05");
  await expect(video.getByRole("link", { name: "alice" })).toHaveAttribute(
    "href",
    "/channel.html?name=alice",
  );
  await expect(video.getByRole("link", { name: "Morning talk" })).toHaveAttribute(
    "href",
    "/?broadcast=alice.hang&recording=20261201T100000Z",
  );
  expect([...new Set(asked)]).toEqual(["?category=just-chatting"]);

  await page.getByRole("link", { name: "Clips" }).click();
  await expect(page).toHaveURL("/category.html?name=just-chatting&tab=clips");
  await expect(page.getByTestId("category-clips")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("category-clips")).toBeVisible();
});

test("a category with no live channel says so", async ({ page }) => {
  await answer(page);
  await page.goto("/category.html?name=nothing");
  await expect(page.getByText("No one is live in nothing right now.")).toBeVisible();
  await page.goto("/category.html");
  await expect(page.getByText("No category was named.")).toBeVisible();
});

test("a browse card links to its category", async ({ page }) => {
  await answer(page);
  await page.goto("/directory.html");
  await page.getByRole("link", { name: "Chess", exact: true }).click();
  await expect(page).toHaveURL("/category.html?name=chess");
});

test("a category in the search results links to its page", async ({ page }) => {
  await page.route("**/api/search?*", (route) =>
    route.fulfill({
      json: {
        query: "ch",
        suggestions: [],
        channels: [],
        live: [],
        clips: [],
        categories: [{ name: "Chess", slug: "chess", channels: 1, viewers: 9 }],
      },
    }),
  );
  await page.goto("/search.html?q=ch&tab=categories");
  await page.getByRole("link", { name: "Chess" }).click();
  await expect(page).toHaveURL("/category.html?name=chess");
});

test("the live tab filters by language and tag, kept in the URL with the sort", async ({
  page,
}) => {
  const live = [
    { name: "Ann", broadcast: "ann.hang", viewers: 4, language: "en", tags: ["PB"] },
    { name: "Ben", broadcast: "ben.hang", viewers: 3, language: "de", tags: ["race"] },
  ].map((c) => ({
    ...c,
    started_at: "2026-12-08T10:00:00Z",
    title: "",
    category: "Chess",
    mature: false,
  }));
  await page.route("**/api/directory", (route) => route.fulfill({ json: { channels: live } }));
  await page.goto("/category.html?name=chess");
  const names = page.locator(".cards .card .channel");
  await expect(names).toHaveText(["Ann", "Ben"]);
  await page.getByLabel("Language").selectOption("de");
  await expect(page).toHaveURL("/category.html?name=chess&lang=de");
  await expect(names).toHaveText(["Ben"]);
  // The sort link keeps the filter.
  await page.getByRole("link", { name: "Recent" }).click();
  await expect(page).toHaveURL("/category.html?name=chess&sort=recent&lang=de");
  await page.goto("/category.html?name=chess&tag=pb");
  await expect(page.getByRole("combobox", { name: /^Tag/ })).toHaveValue("pb");
  await expect(names).toHaveText(["Ann"]);
  await page.goto("/category.html?name=chess&tag=nope");
  await expect(page.getByText("No live channel in Chess matches the filters.")).toBeVisible();
});

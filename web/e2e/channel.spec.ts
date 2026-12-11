// The channel page (#247): live status, tabs that keep their place in the URL, links to it from
// the watch page and the directory, and a phone width with no sideways scroll. The directory,
// recordings and clips are answered by the test, so no stream is needed.
import { expect, type Page, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { followed, signedInFollows } from "./follows.ts";
import { control } from "./stack.ts";

const page0 = "/channel.html?name=alice";

async function answer(page: Page, live: boolean): Promise<void> {
  await page.route("**/api/directory", (route) =>
    route.fulfill({
      json: {
        channels: live ? [{ name: "Alice", broadcast: "alice.hang", viewers: 3 }] : [],
      },
    }),
  );
  await page.route("**/api/vods?*", (route) =>
    route.fulfill({
      json: {
        recordings: [
          { id: "r1", started_at: "2026-12-01T10:00:00Z", duration_ms: 65_000, playlist: "" },
        ],
      },
    }),
  );
  await page.route("**/api/clips?*", (route) =>
    route.fulfill({
      json: {
        clips: [
          {
            id: "c1",
            broadcast: "alice.hang",
            recording: "r1",
            by: "Bob",
            started_at: null,
            duration_ms: 20_000,
            created_at: "2026-12-02T10:00:00Z",
            playlist: "",
            page: "/clip.html?id=c1",
          },
        ],
      },
    }),
  );
}

test("shows LIVE and the viewer count while the channel is live", async ({ page }) => {
  await answer(page, true);
  await page.goto(page0);
  await expect(page.getByRole("heading", { level: 1, name: "Alice" })).toBeVisible();
  await expect(page.getByTestId("channel-live")).toHaveText(/LIVE · 3 viewers/);
  await expect(page.getByRole("link", { name: "Watch live" })).toHaveAttribute(
    "href",
    "/?broadcast=alice.hang",
  );
  await expect(page.getByRole("button", { name: "Share" })).toBeVisible();
  // The notifications bell appears beside Following, for a channel the viewer follows.
  await expect(page.getByRole("button", { name: /Notifications/ })).toHaveCount(0);
});

test("shows Offline when the channel is not live", async ({ page }) => {
  await answer(page, false);
  await page.goto(page0);
  await expect(page.getByTestId("channel-live")).toHaveCount(0);
  await expect(page.locator(".channel-meta")).toContainText("Offline");
  await expect(page.getByRole("link", { name: "Watch live" })).toHaveCount(0);
  // The round badge's styles reach this page, not only the watch page.
  await expect(page.locator(".channel-avatar .badge")).toHaveCSS("border-radius", "50%");
});

test("an offline channel shows its last broadcast with a button to watch it", async ({ page }) => {
  await answer(page, false);
  await page.goto(page0);
  const banner = page.getByTestId("channel-offline");
  await expect(banner).toContainText("alice is offline.");
  await expect(banner).toContainText("1:05");
  await expect(banner.getByRole("link", { name: "Watch the last broadcast" })).toHaveAttribute(
    "href",
    "/?broadcast=alice.hang&recording=r1",
  );
});

test("a live channel has no offline banner", async ({ page }) => {
  await answer(page, true);
  await page.goto(page0);
  await expect(page.getByTestId("channel-live")).toBeVisible();
  await expect(page.getByTestId("channel-offline")).toHaveCount(0);
});

test("a channel that never streamed says so and offers Follow", async ({ page }) => {
  await answer(page, false);
  await page.route("**/api/vods?*", (route) => route.fulfill({ json: { recordings: [] } }));
  await page.goto(page0);
  const banner = page.getByTestId("channel-offline");
  await expect(banner).toContainText("has not streamed yet");
  await expect(banner.getByRole("button", { name: "Follow" })).toBeVisible();
});

test("each tab has its own address and survives a reload", async ({ page }) => {
  await answer(page, false);
  await page.goto(page0);
  const tabs = page.getByRole("navigation", { name: "Channel" });
  await expect(tabs.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");

  await tabs.getByRole("link", { name: "Videos" }).click();
  await expect(page).toHaveURL("/channel.html?name=alice&tab=videos");
  await expect(page.locator(".channel-list a")).toBeVisible();
  await expect(page.getByText("1:05")).toBeVisible();

  await tabs.getByRole("link", { name: "Clips" }).click();
  await expect(page).toHaveURL("/channel.html?name=alice&tab=clips");
  await expect(page.getByRole("link", { name: /Clip by Bob/ })).toHaveAttribute(
    "href",
    "/clip.html?id=c1",
  );

  await tabs.getByRole("link", { name: "About" }).click();
  await expect(page).toHaveURL("/channel.html?name=alice&tab=about");

  await page.reload();
  await expect(tabs.getByRole("link", { name: "About" })).toHaveAttribute("aria-current", "page");
  await expect(tabs.getByRole("link", { name: "Clips" })).not.toHaveAttribute("aria-current");

  await page.goBack();
  await expect(tabs.getByRole("link", { name: "Clips" })).toHaveAttribute("aria-current", "page");

  // Straight to a tab, and a tab that does not exist falls back to home.
  await page.goto("/channel.html?name=alice&tab=clips");
  await expect(tabs.getByRole("link", { name: "Clips" })).toHaveAttribute("aria-current", "page");
  await page.goto("/channel.html?name=alice&tab=nope");
  await expect(tabs.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
});

test("the videos tab shows date, length, category and views, sorted recent or popular", async ({
  page,
}) => {
  await answer(page, false);
  await page.route("**/api/vods?*", (route) =>
    route.fulfill({
      json: {
        recordings: [
          {
            id: "new",
            started_at: "2026-12-03T10:00:00Z",
            duration_ms: 65_000,
            playlist: "",
            views: 2,
            category: "Chess",
          },
          {
            id: "old",
            started_at: "2026-12-01T10:00:00Z",
            duration_ms: 3_723_000,
            playlist: "",
            views: 40,
          },
        ],
      },
    }),
  );
  const rows = page.locator(".channel-video");
  await page.goto("/channel.html?name=alice&tab=videos");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("1:05");
  await expect(rows.nth(0)).toContainText("Chess");
  await expect(rows.nth(0)).toContainText("2 views");
  await expect(rows.nth(1)).toContainText("1:02:03");
  await expect(rows.nth(1)).toContainText("40 views");
  await expect(rows.nth(0).getByRole("link").first()).toHaveAttribute(
    "href",
    "/?broadcast=alice.hang&recording=new",
  );

  const sort = page.getByRole("navigation", { name: "Sort videos" });
  await expect(sort.getByRole("link", { name: "Recent" })).toHaveAttribute("aria-current", "true");
  await sort.getByRole("link", { name: "Popular" }).click();
  await expect(page).toHaveURL("/channel.html?name=alice&tab=videos&sort=popular");
  await expect(rows.nth(0)).toContainText("40 views");

  // The sort survives a reload and a visit straight to it, and back goes to recent.
  await page.reload();
  await expect(rows.nth(0)).toContainText("40 views");
  await page.goBack();
  await expect(rows.nth(0)).toContainText("2 views");
  await page.goto("/channel.html?name=alice&tab=videos&sort=popular");
  await expect(sort.getByRole("link", { name: "Popular" })).toHaveAttribute("aria-current", "true");
});

test("the clips tab sorts top or recent within a time window, and each clip opens its page", async ({
  page,
}) => {
  await answer(page, false);
  const asked: string[] = [];
  await page.route("**/api/clips?*", (route) => {
    asked.push(new URL(route.request().url()).search);
    route.fulfill({
      json: {
        clips: [
          {
            id: "c9",
            broadcast: "alice.hang",
            recording: "r1",
            by: "Bob",
            title: "The save",
            started_at: null,
            duration_ms: 20_000,
            created_at: "2026-12-02T10:00:00Z",
            playlist: "",
            page: "/clip.html?id=c9",
            views: 5,
          },
        ],
      },
    });
  });
  await page.goto("/channel.html?name=alice&tab=clips");
  const sort = page.getByRole("navigation", { name: "Sort clips" });
  const from = page.getByRole("navigation", { name: "Clips from" });
  await expect(page.getByRole("link", { name: /The save/ })).toHaveAttribute(
    "href",
    "/clip.html?id=c9",
  );
  await expect(sort.getByRole("link", { name: "Recent" })).toHaveAttribute("aria-current", "true");
  await expect(from.getByRole("link", { name: "All time" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  expect(asked.at(-1)).toContain("sort=recent");
  expect(asked.at(-1)).toContain("window=all");

  await sort.getByRole("link", { name: "Top" }).click();
  await from.getByRole("link", { name: "Last 7 days" }).click();
  await expect(page).toHaveURL("/channel.html?name=alice&tab=clips&sort=top&window=7d");
  await expect.poll(() => asked.at(-1)).toContain("sort=top");
  expect(asked.at(-1)).toContain("window=7d");

  // The choice survives a reload, and back undoes the last step.
  await page.reload();
  await expect(sort.getByRole("link", { name: "Top" })).toHaveAttribute("aria-current", "true");
  await expect(from.getByRole("link", { name: "Last 7 days" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await page.goBack();
  await expect(page).toHaveURL("/channel.html?name=alice&tab=clips&sort=top");
  await expect(from.getByRole("link", { name: "All time" })).toHaveAttribute(
    "aria-current",
    "true",
  );
});

test("the watch page no longer lists past broadcasts", async ({ page }) => {
  await answer(page, true);
  await page.goto("/?broadcast=alice.hang");
  await expect(page.getByRole("region", { name: "Channel" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Past broadcasts" })).toHaveCount(0);
});

test("the watch page and the directory link to the channel page", async ({ page }) => {
  await answer(page, true);
  await page.goto("/directory.html");
  await page.getByRole("main").getByRole("link", { name: "Alice", exact: true }).click();
  await expect(page).toHaveURL(page0);

  await page.goto("/?broadcast=alice.hang");
  await page.getByRole("region", { name: "Channel" }).getByRole("link", { name: "Alice" }).click();
  await expect(page).toHaveURL(page0);
});

test("fits a phone without sideways scroll", async ({ page }) => {
  await answer(page, true);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(page0);
  await expect(page.getByTestId("channel-live")).toBeVisible();
  for (const tab of ["Videos", "Clips", "About", "Home"]) {
    await page
      .getByRole("navigation", { name: "Channel" })
      .getByRole("link", { name: tab })
      .click();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  }
});

test("without a channel name it points to the directory", async ({ page }) => {
  await page.goto("/channel.html");
  await expect(page.getByRole("link", { name: "See who is live." })).toBeVisible();
});

test("the about tab shows the bio and links, which open in a new tab", async ({ page }) => {
  await answer(page, false);
  await page.route("**/api/channels/alice/info", (route) =>
    route.fulfill({
      json: {
        title: "",
        category: "",
        tags: [],
        language: "",
        mature: false,
        avatar_url: "",
        about: "I run platformers.",
        links: [{ label: "Schedule", url: "https://example.com/schedule" }],
        panels: [],
      },
    }),
  );
  await page.goto(`${page0}&tab=about`);
  await expect(page.getByText("I run platformers.")).toBeVisible();
  const link = page.getByRole("link", { name: "Schedule" });
  await expect(link).toHaveAttribute("href", "https://example.com/schedule");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", /noopener/);
});

test("a channel with no bio says so, and only its owner is offered the edit", async ({ page }) => {
  await answer(page, false);
  await page.route("**/api/channels/alice/info", (route) =>
    route.fulfill({
      json: {
        title: "",
        category: "",
        tags: [],
        language: "",
        mature: false,
        avatar_url: "",
        about: "",
        links: [],
        panels: [],
      },
    }),
  );
  await page.route("**/api/me", (route) => route.fulfill({ status: 401, json: {} }));
  await page.goto(`${page0}&tab=about`);
  await expect(page.getByTestId("about-empty")).toHaveText(/has not written a bio yet/);
  await expect(page.getByRole("link", { name: /Add one/ })).toHaveCount(0);

  await page.unroute("**/api/me");
  await page.route("**/api/me", (route) =>
    route.fulfill({ json: { name: "Alice", role: "streamer" } }),
  );
  await page.reload();
  await expect(page.getByRole("link", { name: /Add one/ })).toHaveAttribute(
    "href",
    "/account.html",
  );
});

// Follow (#239). The click survives the sign-in round trip, on the real control plane.
test("Follow signs a visitor in first and follows after, and the follow stays", async ({
  page,
}) => {
  const channel = `fch_${unique()}`;
  const viewer = `fvw_${unique()}`;
  await signUp(page, channel, "streamer");
  // Each link signs the browser in, so it starts again from nothing before the next account;
  // a link that differs only in its fragment would not reload the page.
  await page.context().clearCookies();
  await page.goto("about:blank");
  await signUp(page, viewer);
  await page.context().clearCookies();

  const here = `${control.webUrl}/channel.html?name=${channel}`;
  await page.goto(here);
  await page.getByRole("button", { name: `Follow ${channel}` }).click();
  await expect(page).toHaveURL(control.accountUrl);
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Email or username").fill(`${viewer}@example.com`);
  await form.getByLabel("Password").fill("correct horse battery");
  await form.getByRole("button", { name: "Sign in", exact: true }).click();

  // Back where the viewer came from, and following.
  await expect(page).toHaveURL(here);
  await expect(page.getByRole("button", { name: `Following ${channel}` })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: `Following ${channel}` })).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Sidebar" }).getByRole("link", { name: channel }),
  ).toBeVisible();

  // The bell beside it chooses notifications for this channel, and the choice is kept.
  await page.getByRole("button", { name: `Notifications for ${channel}: all` }).click();
  await page.getByRole("menuitemradio", { name: "Off" }).click();
  await expect(
    page.getByRole("button", { name: `Notifications for ${channel}: off` }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: `Notifications for ${channel}: off` }),
  ).toBeVisible();

  // Unfollowing sticks too.
  await page.getByRole("button", { name: `Following ${channel}` }).click();
  await page.getByRole("menuitem", { name: "Unfollow" }).click();
  await expect(page.getByRole("button", { name: `Follow ${channel}` })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: `Follow ${channel}` })).toBeVisible();
});

test("the channel header has Follow, and it shows Following for a followed channel", async ({
  page,
}) => {
  await answer(page, true);
  await signedInFollows(page, [followed("Alice", { live: true, viewers: 3 })]);
  await page.goto(page0);
  await expect(page.getByRole("button", { name: "Following Alice" })).toBeVisible();
});

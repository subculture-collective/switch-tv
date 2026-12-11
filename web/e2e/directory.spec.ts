// The directory end to end: a streamer goes live with their key, the channel appears with its
// viewers, and it goes away when the stream stops. controld runs with a 1 s viewer heartbeat.
import type { ChildProcess } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { followed, signedInFollows } from "./follows.ts";
import { listed } from "./stack.ts";
import { publishSrt, signUpStreamer } from "./streamer.ts";

const publishers: ChildProcess[] = [];

test.afterEach(() => {
  for (const ffmpeg of publishers.splice(0)) ffmpeg.kill("SIGKILL");
});

test("lists a channel while it is live, with its viewers", async ({ context, page }) => {
  test.setTimeout(120_000);
  const key = await makeKey(page);

  const directory = await context.newPage();
  await directory.goto("/directory.html");
  await expect(directory.getByRole("status")).toHaveText(/live/);
  const entry = directory.getByRole("main").getByRole("listitem").filter({ hasText: listed.owner });
  await expect(entry).toHaveCount(0);

  // Shown within 5 s of going live.
  let ffmpeg = publish(listed.srtUrl(key));
  await expect(entry).toContainText(/LIVE 0 viewers/, { timeout: 5_000 });

  // Two players watching, then one.
  const first = await context.newPage();
  await first.goto("/directory.html");
  // The name opens the channel's page, which is live with its viewers and links to the player.
  await first.getByRole("main").getByRole("link", { name: listed.owner, exact: true }).click();
  await expect(first).toHaveURL(`/channel.html?name=${listed.name.replace(/\.hang$/, "")}`);
  await expect(first.getByTestId("channel-live")).toContainText("LIVE");
  await first.getByRole("link", { name: "Watch live" }).click();
  await expect(first).toHaveURL(`/?broadcast=${listed.name}`);
  await expect(first.locator("#status")).toHaveText(/s behind live/, { timeout: 20_000 });
  await expect(entry.locator(".card-live")).toContainText(/\b1 viewer\b/, { timeout: 5_000 });
  const second = await context.newPage();
  await second.goto(`/?broadcast=${listed.name}`);
  await expect(entry.locator(".card-live")).toContainText(/\b2 viewers\b/, { timeout: 5_000 });
  await second.close();
  await expect(entry.locator(".card-live")).toContainText(/\b1 viewer\b/, { timeout: 10_000 });

  // Removed within 10 s of the stream ending.
  ffmpeg.kill("SIGINT");
  await expect(entry).toHaveCount(0, { timeout: 10_000 });

  // Also when the streamer vanishes without ending it: SRT gives up after 5 s.
  ffmpeg = publish(listed.srtUrl(key));
  await expect(entry).toHaveCount(1, { timeout: 5_000 });
  ffmpeg.kill("SIGKILL");
  await expect(entry).toHaveCount(0, { timeout: 10_000 });
});

/** Signs up the channel's owner as a streamer and makes their stream key. */
async function makeKey(page: Page): Promise<string> {
  await signUpStreamer(page, listed.owner);
  const section = page.getByRole("region", { name: "Stream key" });
  await section.getByRole("button", { name: "Make a stream key" }).click();
  const value = section.getByLabel(/New key/);
  await expect(value).not.toHaveValue("");
  return value.inputValue();
}

function publish(url: string): ChildProcess {
  const ffmpeg = publishSrt(url);
  publishers.push(ffmpeg);
  return ffmpeg;
}

// Browse: the cards, the sort kept in the URL, and more cards as the list is scrolled. The
// directory is answered by the test, so no stream is needed.
function channels(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `Chan${String(i).padStart(2, "0")}`,
    broadcast: `chan${String(i).padStart(2, "0")}.hang`,
    // The first channel has the most viewers and started first.
    viewers: count - i,
    started_at: new Date(Date.UTC(2026, 11, 8, 10, i)).toISOString(),
    title: i === 0 ? "Any% tonight" : "",
    category: i === 0 ? "Speedrunning" : "",
    tags: i === 0 ? ["en", "PB"] : [],
    language: "",
    mature: false,
  }));
}

async function answer(page: Page, count: number): Promise<void> {
  await page.route("**/api/directory", (route) =>
    route.fulfill({ json: { channels: channels(count) } }),
  );
}

test("a card shows the title, channel, category, tags, viewers and LIVE", async ({ page }) => {
  await answer(page, 2);
  await page.goto("/directory.html");
  const card = page.getByRole("main").getByRole("listitem").filter({ hasText: "Any% tonight" });
  await expect(card.getByRole("link", { name: "Any% tonight" })).toHaveAttribute(
    "href",
    "/?broadcast=chan00.hang",
  );
  await expect(card.getByRole("link", { name: "Chan00" })).toBeVisible();
  await expect(card).toContainText("Speedrunning");
  await expect(card.getByRole("list", { name: "Tags" })).toContainText("PB");
  await expect(card).toContainText(/LIVE 2 viewers/);
});

test("sorting by recency reorders the cards and is kept in the URL", async ({ page }) => {
  await answer(page, 3);
  await page.goto("/directory.html");
  const names = page.locator(".cards .card .channel");
  await expect(names).toHaveText(["Chan00", "Chan01", "Chan02"]);
  await page.getByLabel("Sort by").selectOption("recent");
  await expect(page).toHaveURL(/\/directory\.html\?sort=recent$/);
  await expect(names).toHaveText(["Chan02", "Chan01", "Chan00"]);
  await page.reload();
  await expect(page.getByLabel("Sort by")).toHaveValue("recent");
  await expect(names).toHaveText(["Chan02", "Chan01", "Chan00"]);
  await page.getByLabel("Sort by").selectOption("viewers");
  await expect(page).toHaveURL(/\/directory\.html$/);
});

test("scrolling to the end loads more cards, and the button does too", async ({ page }) => {
  await answer(page, 60);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/directory.html");
  const cards = page.locator(".cards .card");
  await expect(cards).toHaveCount(24);
  const more = page.getByRole("button", { name: "Load more" });
  await more.scrollIntoViewIfNeeded();
  await expect(cards).toHaveCount(48);
  await more.scrollIntoViewIfNeeded();
  await expect(cards).toHaveCount(60);
  await expect(more).toHaveCount(0);
});

const mixed = [
  {
    name: "Ann",
    broadcast: "ann.hang",
    viewers: 4,
    language: "en",
    tags: ["PB", "Race"],
    mature: false,
  },
  { name: "Ben", broadcast: "ben.hang", viewers: 3, language: "de", tags: ["race"], mature: true },
  { name: "Cy", broadcast: "cy.hang", viewers: 2, language: "en", tags: [], mature: true },
].map((c) => ({ ...c, started_at: "2026-12-08T10:00:00Z", title: "", category: "Chess" }));

test("language, tag and mature filters narrow the cards and are kept in the URL", async ({
  page,
}) => {
  await page.route("**/api/directory", (route) => route.fulfill({ json: { channels: mixed } }));
  await page.goto("/directory.html");
  const names = page.locator(".cards .card .channel");
  await expect(names).toHaveText(["Ann", "Ben", "Cy"]);

  await page.getByLabel("Language").selectOption("en");
  await expect(page).toHaveURL(/\/directory\.html\?lang=en$/);
  await expect(names).toHaveText(["Ann", "Cy"]);
  await page.getByRole("combobox", { name: /^Tag/ }).selectOption("race");
  await expect(page).toHaveURL(/\?lang=en&tag=race$/);
  await expect(names).toHaveText(["Ann"]);
  await page.getByRole("combobox", { name: /^Tag/ }).selectOption("");
  await page.getByLabel("Mature").selectOption("only");
  await expect(page).toHaveURL(/\?lang=en&mature=only$/);
  await expect(names).toHaveText(["Cy"]);

  // A shared URL shows the same selection, and a filter that matches nothing says so.
  await page.goto("/directory.html?sort=recent&tag=pb&mature=hide");
  await expect(page.getByRole("combobox", { name: /^Tag/ })).toHaveValue("pb");
  await expect(page.getByLabel("Mature")).toHaveValue("hide");
  await expect(names).toHaveText(["Ann"]);
  await page.goto("/directory.html?lang=fr");
  await expect(page.getByLabel("Language")).toHaveValue("fr");
  await expect(page.getByRole("status")).toHaveText("no live channel matches the filters");
});

test("a viewer who hides mature streams has no mature filter, and none is shown", async ({
  page,
}) => {
  await page.route("**/api/directory", (route) => route.fulfill({ json: { channels: mixed } }));
  await page.goto("/directory.html");
  await page.evaluate(() => localStorage.setItem("zaal-mature", '"hide"'));
  await page.goto("/directory.html?mature=only");
  await expect(page.getByLabel("Language")).toBeVisible();
  await expect(page.getByLabel("Mature")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("no live channel matches the filters");
  await page.goto("/directory.html");
  await expect(page.locator(".cards .card .channel")).toHaveText(["Ann"]);
});

// The home page (#241): the live channels, then recordings and clips, each answered by the test.
const recent = [
  {
    broadcast: "chan00.hang",
    id: "20261210T100000Z",
    started_at: "2026-12-10T10:00:00Z",
    duration_ms: 3_725_000,
    playlist: "/api/vods/chan00.hang/20261210T100000Z/index.m3u8",
    views: 5,
    title: "Last night's run",
    category: "Speedrunning",
  },
];
const top = [
  {
    id: "c1",
    broadcast: "chan00.hang",
    recording: "20261210T100000Z",
    by: "Zed",
    started_at: null,
    duration_ms: 30_000,
    created_at: "2026-12-10T11:00:00Z",
    playlist: "/api/clips/c1/index.m3u8",
    page: "/clip.html?id=c1",
    views: 9,
  },
];

async function answerHome(
  page: Page,
  { live = 2, vods = 200, clips = 200 }: { live?: number; vods?: number; clips?: number } = {},
): Promise<void> {
  await answer(page, live);
  await page.route("**/api/vods", (route) =>
    vods === 200
      ? route.fulfill({ json: { recordings: recent } })
      : route.fulfill({ status: vods, json: {} }),
  );
  await page.route("**/api/clips?*", (route) =>
    clips === 200 ? route.fulfill({ json: { clips: top } }) : route.fulfill({ status: clips }),
  );
}

test("home lists live channels, then recordings and clips, and no featured stream", async ({
  page,
}) => {
  await answerHome(page);
  await page.goto("/home.html");
  const main = page.getByRole("main");
  const headings = main.getByRole("heading", { level: 2 });
  await expect(headings).toHaveText(["Live channels", "Recent recordings", "Top clips"]);
  await expect(main.locator("video")).toHaveCount(0);

  const live = main.getByRole("region", { name: "Live channels" });
  await expect(live.getByRole("link", { name: "Any% tonight" })).toHaveAttribute(
    "href",
    "/?broadcast=chan00.hang",
  );
  const recording = main.getByRole("region", { name: "Recent recordings" });
  await expect(recording.getByRole("link", { name: "Last night's run" })).toHaveAttribute(
    "href",
    "/?broadcast=chan00.hang&recording=20261210T100000Z",
  );
  await expect(recording).toContainText("1:02:05");
  const clip = main.getByRole("region", { name: "Top clips" });
  await expect(clip.getByRole("link", { name: "Clip by Zed" })).toHaveAttribute(
    "href",
    "/clip.html?id=c1",
  );

  // Home is the current page in the sidebar, and the sidebar's Browse goes to the grid.
  const side = page.getByRole("navigation", { name: "Sidebar" });
  await expect(side.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  await expect(side.getByRole("link", { name: "Browse" })).toHaveAttribute(
    "href",
    "/directory.html",
  );
});

test("with no one live, home says so in one line and the other rows move up", async ({ page }) => {
  await answerHome(page, { live: 0 });
  await page.goto("/home.html");
  const live = page.getByRole("region", { name: "Live channels" });
  await expect(live.getByText("No one is live right now.")).toBeVisible();
  await expect(live.locator(".cards > li")).toHaveCount(0);
  const [liveBox, recordingsBox] = await Promise.all([
    live.boundingBox(),
    page.getByRole("region", { name: "Recent recordings" }).boundingBox(),
  ]);
  expect(liveBox?.height ?? 999).toBeLessThan(110);
  expect(recordingsBox?.y ?? 0).toBeLessThan((liveBox?.y ?? 0) + 140);
  await expect(page.getByRole("region", { name: "Top clips" }).locator(".cards > li")).toHaveCount(
    1,
  );
});

test("a row that fails says so and the other rows still show", async ({ page }) => {
  await answerHome(page, { vods: 500 });
  await page.goto("/home.html");
  await expect(page.getByText("Cannot load the recordings right now.")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Live channels" }).locator(".cards > li"),
  ).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Top clips" }).locator(".cards > li")).toHaveCount(
    1,
  );
});

test("a viewer who hides mature streams does not see them on home", async ({ page }) => {
  await answerHome(page);
  await page.route("**/api/directory", (route) => route.fulfill({ json: { channels: mixed } }));
  await page.goto("/home.html");
  await page.evaluate(() => localStorage.setItem("zaal-mature", '"hide"'));
  await page.goto("/home.html");
  const live = page.getByRole("region", { name: "Live channels" });
  await expect(live.locator(".card .channel")).toHaveText(["Ann"]);
});

// Signed in, the home page starts with the followed channels (#248).
test("signed in, home starts with followed live channels, then recommends the rest", async ({
  page,
}) => {
  await answerHome(page, { live: 4 });
  // chan00 and chan01 are live and followed, chan02 is the viewer's own, and chan03 is the rest.
  await signedInFollows(page, [
    followed("chan01", { live: true, viewers: 3, title: "Second" }),
    followed("Quiet"),
    followed("chan00", { live: true, viewers: 30, title: "First" }),
  ]);
  await page.route("**/api/me", (route) =>
    route.fulfill({ json: { email: "v@example.com", name: "Chan02", role: "viewer" } }),
  );
  const asked: string[][] = [];
  await page.route("**/api/clips?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has("channel")) asked.push(query.getAll("channel"));
    return route.fulfill({ json: { clips: top } });
  });
  await page.goto("/home.html");
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 2 })).toHaveText([
    "Followed channels",
    "Recommended",
    "Clips from channels you follow",
    "Recent recordings",
    "Top clips",
  ]);
  const row = (name: string) => main.getByRole("region", { name, exact: true });
  await expect(row("Followed channels").locator(".card-title")).toHaveText(["First", "Second"]);
  await expect(row("Recommended").locator(".card .channel")).toHaveText(["Chan03"]);
  await expect(
    row("Clips from channels you follow").getByRole("link", { name: "Clip by Zed" }),
  ).toBeVisible();
  expect(asked[0]).toEqual(["chan00.hang", "chan01.hang", "quiet.hang"]);
  await expect(main.getByText("Sign in or sign up")).toHaveCount(0);

  // Following a recommended channel moves its card up, and the row it leaves empty goes.
  await row("Recommended")
    .getByRole("button", { name: /^Follow/ })
    .click();
  await expect(row("Recommended")).toHaveCount(0);
});

test("signed in with no followed channel live, home says so and recommends others", async ({
  page,
}) => {
  await answerHome(page, { live: 2 });
  await signedInFollows(page, [followed("Quiet")]);
  await page.goto("/home.html");
  const main = page.getByRole("main");
  await expect(main.getByText("None of the channels you follow is live right now.")).toBeVisible();
  await expect(
    main.getByRole("region", { name: "Recommended" }).locator(".cards > li"),
  ).toHaveCount(2);
});

test("a new account's home offers categories to find channels in", async ({ page }) => {
  await answerHome(page, { live: 0, clips: 200 });
  await signedInFollows(page, []);
  await page.route("**/api/categories", (route) =>
    route.fulfill({
      json: { categories: [{ name: "Just Chatting", slug: "just-chatting", channels: 2 }] },
    }),
  );
  await page.goto("/home.html");
  const followedRow = page.getByRole("region", { name: "Followed channels" });
  await expect(followedRow).toContainText("You do not follow any channels yet.");
  await expect(followedRow.getByRole("link", { name: "Just Chatting" })).toHaveAttribute(
    "href",
    /^\/category\.html\?/,
  );
  // With no one live there is nothing to recommend, and the page still has the past.
  await expect(page.getByRole("main").getByRole("heading", { level: 2 })).toHaveText([
    "Followed channels",
    "Recent recordings",
    "Top clips",
  ]);
});

// Follow buttons on the cards, and the following page (#239, #251). The follow endpoints are
// answered by the test too.
test("a card's Follow shows at once, offers Undo on unfollow, and works from the keyboard", async ({
  page,
}) => {
  await answer(page, 1);
  const follows = await signedInFollows(page, []);
  let release: () => void = () => {};
  follows.hold = new Promise((resolve) => {
    release = resolve;
  });
  await page.goto("/directory.html");
  const card = page.getByRole("main").getByRole("listitem").filter({ hasText: "Any% tonight" });
  await card.getByRole("button", { name: "Follow Chan00" }).click();
  // The server has not answered, and the button already says so.
  await expect(card.getByRole("button", { name: "Following Chan00" })).toBeVisible();
  release();
  await expect.poll(() => follows.calls).toEqual(["PUT chan00"]);

  // Enter opens the menu, Escape closes it and keeps the focus on the button.
  const button = card.getByRole("button", { name: "Following Chan00" });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "Following Chan00" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(button).toBeFocused();

  // Unfollow asks nothing; Undo is offered, and takes it back.
  await button.click();
  await page.getByRole("menuitem", { name: "Unfollow" }).click();
  await expect(card.getByRole("button", { name: "Follow Chan00" })).toBeVisible();
  const notice = page.locator(".follow-notice p").filter({ hasText: "Unfollowed Chan00." });
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(card.getByRole("button", { name: "Following Chan00" })).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => follows.calls).toEqual(["PUT chan00", "DELETE chan00", "PUT chan00"]);
});

test("Undo goes away after a few seconds", async ({ page }) => {
  await answer(page, 1);
  await signedInFollows(page, [followed("Chan00", { live: true, viewers: 1 })]);
  await page.goto("/directory.html");
  await page.getByRole("button", { name: "Following Chan00" }).click();
  await page.getByRole("menuitem", { name: "Unfollow" }).click();
  const undo = page.getByRole("button", { name: "Undo" });
  await expect(undo).toBeVisible();
  await expect(undo).toBeHidden({ timeout: 9_000 });
});

test("a follow the server refuses is taken back with a message", async ({ page }) => {
  await answer(page, 1);
  const follows = await signedInFollows(page, []);
  follows.refuse = { status: 409, error: "you can follow at most 500 channels" };
  await page.goto("/directory.html");
  await page.getByRole("button", { name: "Follow Chan00" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not follow Chan00: you can follow at most 500 channels",
  );
  await expect(page.getByRole("button", { name: "Follow Chan00" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Following Chan00" })).toHaveCount(0);
});

test("the following page lists live channels with category and viewers, then offline ones", async ({
  page,
}) => {
  await answer(page, 0);
  await signedInFollows(page, [
    followed("Alice", {
      live: true,
      viewers: 3,
      started_at: "2026-12-08T10:00:00Z",
      title: "Any% tonight",
      category: "Speedrunning",
    }),
    followed("Bob", { last_live_at: new Date(Date.now() - 3 * 86_400_000).toISOString() }),
    followed("Cleo"),
  ]);
  await page.goto("/following.html");
  await expect(page.getByRole("heading", { level: 1, name: "Following" })).toBeVisible();
  const live = page.getByRole("list", { name: "Followed channels that are live" });
  await expect(live).toContainText("Alice");
  await expect(live).toContainText("Speedrunning");
  await expect(live).toContainText("3 viewers");
  const offline = page.getByRole("list", { name: "Followed channels that are offline" });
  await expect(offline.getByRole("listitem")).toHaveCount(2);
  await expect(offline.getByRole("listitem").filter({ hasText: "Bob" })).toContainText(
    "Last live 3 days ago",
  );
  await expect(offline.getByRole("link", { name: "Bob" })).toHaveAttribute(
    "href",
    "/channel.html?name=bob",
  );
  // Unfollowing from here works like everywhere else.
  await offline.getByRole("button", { name: "Following Bob" }).click();
  await page.getByRole("menuitem", { name: "Unfollow" }).click();
  await expect(offline.getByRole("listitem")).toHaveCount(1);
});

test("the following page reaches a phone with no sideways scroll", async ({ page }) => {
  await answer(page, 0);
  await signedInFollows(page, [
    followed("Alice", {
      live: true,
      viewers: 3,
      title: "A long title ".repeat(8),
      category: "Chess",
    }),
    followed("Bob_the_channel_with_a_long_name", { last_live_at: "2026-12-01T10:00:00Z" }),
  ]);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/following.html");
  await expect(page.getByRole("heading", { level: 2, name: "Offline" })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test("signed out, the following page asks to sign in, and the top bar links to it", async ({
  page,
}) => {
  await answer(page, 0);
  await page.goto("/directory.html");
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Following" })
    .click();
  await expect(page).toHaveURL("/following.html");
  await expect(page.getByRole("link", { name: "Log in or sign up" })).toBeVisible();
  await expect(page.getByRole("list", { name: /Followed channels/ })).toHaveCount(0);
});

test("on a phone, the top bar's links are in a menu", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await answer(page, 0);
  await page.goto("/directory.html");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const links = page.getByRole("navigation", { name: "Main" }).getByRole("link");
  await expect(links).toHaveCount(0);
  await menu.click();
  await expect(links).toHaveText(["Live channels", "Following", "Account", "About Zaal"]);
  await page.keyboard.press("Escape");
  await expect(links).toHaveCount(0);
  await expect(menu).toBeFocused();
  await menu.click();
  await page.getByRole("link", { name: "Following" }).click();
  await expect(page).toHaveURL("/following.html");
});

// The bell (#244): one notification for each live session of a followed channel.
const sessionOne = "2026-12-08T10:00:00Z";
const alice = followed("Alice", {
  live: true,
  viewers: 3,
  category: "Chess",
  started_at: sessionOne,
});
const bob = followed("Bob", { live: true, viewers: 1, started_at: "2026-12-08T09:00:00Z" });

test("the bell counts unread live sessions, and opening one goes to the watch page and reads it", async ({
  page,
}) => {
  await answer(page, 0);
  const follows = await signedInFollows(page, [alice, bob, followed("Cleo")]);
  await page.goto("/directory.html");
  const bell = page.getByRole("button", { name: "Notifications, 2 unread" });
  await expect(bell).toBeVisible();
  await bell.click();
  const menu = page.getByRole("menu", { name: "Notifications" });
  // The newest session first; the offline channel is not in it.
  await expect(menu.getByRole("menuitem")).toHaveText([
    /Alice is live.*Chess · 3 viewers/,
    /Bob is live/,
    "Mark all as read",
  ]);
  await expect(menu).not.toContainText("Cleo");

  await menu.getByRole("menuitem", { name: /Alice is live/ }).click();
  await expect(page).toHaveURL("/?broadcast=alice.hang");
  await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();

  // The same session stays read after a reload; a new session of the channel is unread again.
  await page.reload();
  await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();
  follows.list = [
    followed("Alice", { live: true, viewers: 2, started_at: "2026-12-08T20:00:00Z" }),
    bob,
  ];
  await page.reload();
  await expect(page.getByRole("button", { name: "Notifications, 2 unread" })).toBeVisible();
});

test("Mark all as read clears the count, and Escape closes the menu", async ({ page }) => {
  await answer(page, 0);
  await signedInFollows(page, [alice, bob]);
  await page.goto("/directory.html");
  const bell = page.getByRole("button", { name: "Notifications, 2 unread" });
  await bell.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Mark all as read" }).click();
  await expect(page.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Alice is live/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Notifications", exact: true })).toBeFocused();
});

test("the bell is for signed-in viewers only, and fits a phone", async ({ page }) => {
  await answer(page, 0);
  await page.goto("/directory.html");
  await expect(page.getByRole("link", { name: "Log in" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Notifications/ })).toHaveCount(0);

  await signedInFollows(page, [alice, bob]);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.reload();
  await page.getByRole("button", { name: "Notifications, 2 unread" }).click();
  const box = await page.getByRole("menu", { name: "Notifications" }).boundingBox();
  expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(360);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

// Notifications per channel (#253).
test("a channel with notifications off has no bell entry, and the choice goes to the server", async ({
  page,
}) => {
  await answer(page, 1);
  const follows = await signedInFollows(page, [
    followed("Chan00", { live: true, viewers: 1, started_at: sessionOne }),
    followed("Bob", { live: true, viewers: 2, started_at: "2026-12-08T09:00:00Z", notify: false }),
  ]);
  await page.goto("/directory.html");
  // Bob is live but silenced: one notification, not two.
  await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();

  const choice = page.getByRole("button", { name: "Notifications for Chan00: all" });
  await choice.click();
  await expect(page.getByRole("menuitemradio", { name: "All notifications" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Off" }).click();
  await expect(page.getByRole("button", { name: "Notifications for Chan00: off" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
  await expect.poll(() => follows.calls).toEqual(['PUT chan00 {"notify":false}']);

  // Turning it on again brings the entry back.
  await page.getByRole("button", { name: "Notifications for Chan00: off" }).click();
  await page.getByRole("menuitemradio", { name: "All notifications" }).click();
  await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();
});

test("a notification setting the server refuses is put back with a message", async ({ page }) => {
  await answer(page, 1);
  const follows = await signedInFollows(page, [
    followed("Chan00", { live: true, viewers: 1, started_at: sessionOne }),
  ]);
  follows.refuse = { status: 429, error: "too many changes; wait 2 s" };
  await page.goto("/directory.html");
  await page.getByRole("button", { name: "Notifications for Chan00: all" }).click();
  await page.getByRole("menuitemradio", { name: "Off" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not change notifications for Chan00: too many changes; wait 2 s",
  );
  await expect(page.getByRole("button", { name: "Notifications for Chan00: all" })).toBeVisible();
});

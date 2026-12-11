// The chat overlay for OBS (overlay.html): a transparent page with the chat of a stream and no
// controls, which reads as a guest even in a browser that is signed in.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { Centrifuge } from "centrifuge";
import { signUp, unique } from "./accounts.ts";
import { chat, control, webUrl } from "./stack.ts";

// One pixel that is red, then blue, for ever.
const blinking =
  "R0lGODlhAQABAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==";

/** Signs up an account and keeps its page, signed in. */
async function signedIn(browser: Browser, name: string, role?: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signUp(page, name, role);
  return page;
}

/** Makes a chat call as the account signed in on the page, and returns the reply's data. */
async function rpcAs(page: Page, method: string, data: Record<string, unknown>) {
  const { token } = await page.evaluate(async () => (await fetch("/api/chat/token")).json());
  const client = new Centrifuge(chat.gatewayUrl, { token });
  client.connect();
  try {
    return (await client.rpc(method, data)).data;
  } finally {
    client.disconnect();
  }
}

test("the overlay shows a stream's chat as a transparent guest and drops deleted messages", async ({
  browser,
}) => {
  const run = unique();
  const channel = `alice_${run}`;
  const stream = `chat:${channel}.hang`;
  const alice = await signedIn(browser, channel, "streamer");
  const added = await alice.request.post(`${control.webUrl}/api/channels/${channel}/emotes`, {
    data: { code: "Blink", image: blinking },
  });
  expect(added.status()).toBe(201);
  const moderator = await signedIn(browser, `mod_${run}`, "moderator");

  // History shows when the overlay opens. The page is Alice's, who is signed in, so that it
  // proves the overlay does not ask for a login.
  const first = await rpcAs(alice, "chat:send", { channel: stream, text: "first" });
  const overlay = await alice.context().newPage();
  const requested: string[] = [];
  overlay.on("request", (request) => requested.push(new URL(request.url()).pathname));
  await overlay.goto(`${control.webUrl}/overlay.html?broadcast=${channel}.hang`);
  const rows = overlay.locator(".overlay-row");
  await expect(rows).toHaveText([/alice_\w+: first$/]);

  // A new message shows at once, with its badge, colour, emoji and the channel's emote.
  await rpcAs(moderator, "chat:send", { channel: stream, text: "hi :fire: Blink :nope:" });
  const row = rows.last();
  await expect(row).toBeVisible({ timeout: 1000 });
  await expect(row).toContainText("🔥 :nope:");
  await expect(row.getByRole("img", { name: "Moderator" })).toBeVisible();
  await expect(row.getByRole("img", { name: "Blink" })).toHaveAttribute("src", /^\/api\/emotes\//);
  const colours = await row.evaluate((element) => ({
    name: getComputedStyle(element.querySelector(".chat-user") as Element).color,
    text: getComputedStyle(element).color,
  }));
  expect(colours.name).not.toBe(colours.text);

  // Transparent, in the dark theme, with nothing to type in.
  expect(
    await overlay.evaluate(() =>
      [document.documentElement, document.body].map(
        (element) => getComputedStyle(element).backgroundColor,
      ),
    ),
  ).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
  expect(await overlay.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  await expect(overlay.getByRole("textbox")).toHaveCount(0);
  expect(requested).not.toContain("/api/chat/token");

  // A deleted message goes at once.
  await rpcAs(moderator, "chat:delete", { channel: stream, id: first.id });
  await expect(rows).toHaveText([/mod_\w+: hi/]);
});

test("the overlay keeps the messages that fit, and fades them", async ({ browser, page }) => {
  const run = unique();
  const channel = `bob_${run}`;
  const bob = await signedIn(browser, channel);
  const stream = `chat:${channel}.hang`;

  // A window that holds about four rows at the default size.
  await page.setViewportSize({ width: 360, height: 150 });
  await page.goto(`/overlay.html?broadcast=${channel}.hang`);
  const rows = page.locator(".overlay-row");
  const { token } = await bob.evaluate(async () => (await fetch("/api/chat/token")).json());
  const client = new Centrifuge(chat.gatewayUrl, { token });
  client.connect();
  try {
    for (let n = 1; n <= 12; n++) await client.rpc("chat:send", { channel: stream, text: `m${n}` });
  } finally {
    client.disconnect();
  }
  await expect(rows.last()).toHaveText(/: m12$/);
  expect(await rows.count()).toBeLessThan(8);
  expect(
    await rows.first().evaluate((row) => row.getBoundingClientRect().top),
  ).toBeGreaterThanOrEqual(0);

  // With ?fade= a message leaves by itself; without it, none does.
  const fading = await browser.newPage();
  await fading.goto(`${webUrl}/overlay.html?broadcast=${channel}.hang&fade=2&size=12`);
  await expect(fading.locator(".overlay-row")).not.toHaveCount(0);
  await expect(fading.locator(".overlay-row")).toHaveCount(0, { timeout: 8000 });
  await expect(rows.last()).toHaveText(/: m12$/);

  // The newest stays in a window too short for it.
  await page.setViewportSize({ width: 360, height: 20 });
  await expect(rows).toHaveText([/: m12$/]);
});

test("the overlay says what is wrong with its address", async ({ page }) => {
  await page.goto("/overlay.html");
  await expect(page.locator("#overlay")).toContainText("Add ?broadcast=<name>.hang");
  await page.goto("/overlay.html?broadcast=a%20b");
  await expect(page.locator("#overlay")).toContainText("is not a stream name");
});

import { type Browser, expect, type Page, test } from "@playwright/test";
import { Centrifuge } from "centrifuge";
import { signUp, unique } from "./accounts.ts";
import { chat, control } from "./stack.ts";

async function open(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** Signs up a new account and joins a stream's chat with it. */
async function join(browser: Browser, broadcast: string, name: string, role?: string) {
  const page = await open(browser);
  await signUp(page, name, role);
  await page.goto(`${control.webUrl}/chat.html?broadcast=${broadcast}`);
  await expect(page.getByRole("status")).toHaveText(`joined chat:${broadcast} as ${name}`);
  return page;
}

/** Opens a stream's chat without signing in. */
async function watch(browser: Browser, broadcast: string) {
  const page = await open(browser);
  await page.goto(`/chat.html?broadcast=${broadcast}`);
  await expect(page.getByRole("status")).toHaveText(`reading chat:${broadcast}; sign in to send`);
  return page;
}

/** Sends from one page and returns the milliseconds until the other page shows the message. */
async function deliveryTime(from: Page, to: Page, text: string): Promise<number> {
  // Both pages read the same machine's clock.
  await to.evaluate((expected) => {
    const log = document.querySelector("#log");
    if (!log) throw new Error("no chat log");
    const arrival = new Promise<number>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!log.textContent?.includes(expected)) return;
        observer.disconnect();
        resolve(Date.now());
      });
      observer.observe(log, { childList: true });
    });
    Object.assign(window, { arrival });
  }, text);

  await from.getByLabel("Message").fill(text);
  const sent = await from.evaluate(() => {
    const at = Date.now();
    document.querySelector<HTMLFormElement>("#send")?.requestSubmit();
    return at;
  });
  const arrived = await to.evaluate(
    () => (window as unknown as { arrival: Promise<number> }).arrival,
  );
  return arrived - sent;
}

/** Makes a chat call as the account signed in on the page. */
async function rpcAs(page: Page, method: string, data: Record<string, unknown>): Promise<void> {
  const { token } = await page.evaluate(async () => (await fetch("/api/chat/token")).json());
  const client = new Centrifuge(chat.gatewayUrl, { token });
  client.connect();
  try {
    await client.rpc(method, data);
  } finally {
    client.disconnect();
  }
}

/** The account ID of the account signed in on the page, from its chat token. */
async function accountId(page: Page): Promise<string> {
  const { token } = await page.evaluate(async () => (await fetch("/api/chat/token")).json());
  const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(payload, "base64").toString()).sub;
}

/** Types a message and presses Send. */
async function type(page: Page, text: string): Promise<void> {
  await page.getByLabel("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

test("accounts chat in a stream's channel, guests read it, and moderators delete", async ({
  browser,
}) => {
  // A channel and accounts of its own, so earlier runs' history does not show up.
  const run = unique();
  const broadcast = `chat-${run}.hang`;
  const alice = await join(browser, broadcast, `alice_${run}`);
  const bob = await join(browser, broadcast, `bob_${run}`);

  const there = await deliveryTime(alice, bob, "hello bob");
  const back = await deliveryTime(bob, alice, "hello alice");
  console.log(`chat delivery between two browsers: ${there} ms and ${back} ms`);
  expect(there).toBeLessThan(500);
  expect(back).toBeLessThan(500);

  const guest = await watch(browser, broadcast);
  await expect(guest.getByLabel("Message")).toBeDisabled();
  const items = guest.getByRole("listitem");
  await expect(items).toHaveText([/alice_\w+: hello bob$/, /bob_\w+: hello alice$/]);
  for (const item of await items.all()) {
    await expect(item).toHaveAttribute("data-received-at", /^\d{13}$/);
  }

  const moderator = await join(browser, broadcast, `mod_${run}`, "moderator");
  const id = await items.first().getAttribute("data-id");
  await rpcAs(moderator, "chat:delete", { channel: `chat:${broadcast}`, id });
  const late = await watch(browser, broadcast);
  for (const page of [alice, bob, guest, moderator, late]) {
    await expect(page.getByRole("listitem")).toHaveText([/bob_\w+: hello alice$/]);
  }

  for (const page of [alice, bob, guest, moderator, late]) await page.context().close();
});

test("the send box says why a message cannot go out, and keeps it", async ({ browser }) => {
  const run = unique();
  const broadcast = `rules-${run}.hang`;
  const channel = `chat:${broadcast}`;
  const name = `alice_${run}`;
  const alice = await join(browser, broadcast, name);
  const moderator = await join(browser, broadcast, `mod_${run}`, "moderator");
  // A second tab of the same account, which has not sent anything itself.
  const tab = await alice.context().newPage();
  await tab.goto(`${control.webUrl}/chat.html?broadcast=${broadcast}`);
  await expect(tab.getByRole("status")).toHaveText(`joined ${channel} as ${name}`);
  const blocked = (page: Page) => page.locator("#blocked");
  const send = (page: Page) => page.getByRole("button", { name: "Send" });

  // Slow mode shows as it is turned on, and counts down after a message.
  await rpcAs(moderator, "chat:slow", { channel, seconds: 30 });
  await expect(alice.locator(".chat-rule")).toHaveText("Slow mode: one message every 30s.");
  await type(alice, "first");
  await expect(blocked(alice)).toHaveText(/^Slow mode: you can send again in \d+s\.$/);
  await expect(send(alice)).toBeDisabled();
  await expect(alice.getByRole("listitem")).toHaveText([/: first$/]);

  // The other tab learns of the wait from the service, and keeps the draft.
  await type(tab, "second");
  await expect(tab.getByRole("alert")).toHaveText(
    /^Slow mode: one message every 30s; try again in \d+s\.$/,
  );
  await expect(tab.getByLabel("Message")).toHaveValue("second");
  // Joining again shows the wait before sending.
  await tab.reload();
  await expect(blocked(tab)).toHaveText(/^Slow mode: you can send again in \d+s\.$/);

  await rpcAs(moderator, "chat:slow", { channel, seconds: 0 });
  await expect(blocked(alice)).toHaveCount(0);
  await expect(alice.locator(".chat-rule")).toHaveCount(0);

  // A blocked word is refused with its own message.
  await type(alice, "an e2eblockedword here");
  await expect(alice.getByRole("alert")).toHaveText(/blocked word/);
  await expect(alice.getByLabel("Message")).toHaveValue("an e2eblockedword here");

  // A time-out and a ban stop sending at once, and lifting them starts it again.
  const user = await accountId(alice);
  await rpcAs(moderator, "chat:timeout", { channel, user_id: user, seconds: 120 });
  await expect(blocked(alice)).toHaveText(/^You are timed out for another (2m|1m \d+s)\.$/);
  await expect(send(alice)).toBeDisabled();
  await rpcAs(moderator, "chat:ban", { channel, user_id: user });
  await expect(blocked(alice)).toHaveText("You are banned from this channel.");
  await expect(alice.getByLabel("Message")).toBeDisabled();
  await rpcAs(moderator, "chat:unban", { channel, user_id: user });
  await expect(blocked(alice)).toHaveCount(0);
  await type(alice, "back");
  await expect(alice.getByRole("listitem")).toHaveText([/: first$/, /: back$/]);

  for (const page of [alice, moderator]) await page.context().close();
});

test("a message that mentions the viewer is highlighted for them alone", async ({ browser }) => {
  const run = unique();
  const broadcast = `mention-${run}.hang`;
  const name = `alice_${run}`;
  const alice = await join(browser, broadcast, name);
  const bob = await join(browser, broadcast, `bob_${run}`);
  const guest = await watch(browser, broadcast);

  await type(bob, `hi @${name.toUpperCase()}`);
  await type(alice, `my name is @${name}`);
  const highlighted = (page: Page) => page.locator("li.mentions-viewer");
  for (const page of [alice, bob, guest]) await expect(page.getByRole("listitem")).toHaveCount(2);
  await expect(highlighted(alice)).toHaveText([/hi @ALICE_\w+$/]);
  await expect(highlighted(bob)).toHaveCount(0);
  await expect(highlighted(guest)).toHaveCount(0);

  for (const page of [alice, bob, guest]) await page.context().close();
});

test("shortcodes show as emoji, and unknown ones as text", async ({ browser }) => {
  const run = unique();
  const page = await join(browser, `emoji-${run}.hang`, `emoji_${run}`);

  await type(page, "so :fire: and :no_such_emoji:");
  await expect(page.getByRole("listitem")).toHaveText([/: so 🔥 and :no_such_emoji:$/]);

  await page.context().close();
});

// One pixel that is red, then blue, for ever.
const blinking =
  "R0lGODlhAQABAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==";

test("a channel's emote codes show as images, still for reduced motion", async ({ browser }) => {
  const run = unique();
  // The streamer's own chat: the channel is their name.
  const name = `emo_${run}`;
  const page = await join(browser, `${name}.hang`, name, "streamer");
  const added = await page.request.post(`${control.webUrl}/api/channels/${name}/emotes`, {
    data: { code: "Blink", image: blinking },
  });
  expect(added.status()).toBe(201);
  await page.reload();

  await type(page, "hi Blink Blink123");
  const row = page.getByRole("listitem");
  const emote = row.getByRole("img", { name: "Blink" });
  await expect(emote).toHaveAttribute("title", "Blink");
  await expect(emote).toHaveAttribute("src", /^\/api\/emotes\//);
  await expect(row).toHaveText(/: hi {2}Blink123$/);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(row.locator("canvas.chat-emote")).toHaveCount(1);
  // The first frame, red.
  await expect
    .poll(() =>
      row
        .locator("canvas")
        .evaluate((canvas: HTMLCanvasElement) => [
          ...(canvas.getContext("2d")?.getImageData(0, 0, 1, 1).data ?? []),
        ]),
    )
    .toEqual([255, 0, 0, 255]);

  // An image that does not load leaves its code.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.route("**/api/emotes/**", (route) => route.abort());
  await page.reload();
  await expect(row).toHaveText(/: hi Blink Blink123$/);
  await expect(row.getByRole("img")).toHaveCount(0);

  await page.context().close();
});

test("a draft survives a reload, and Up recalls sent messages", async ({ browser }) => {
  const run = unique();
  const broadcast = `drafts-${run}.hang`;
  const page = await join(browser, broadcast, `drafts_${run}`);
  const box = page.getByLabel("Message");

  await box.fill("half a thought");
  await page.reload();
  await expect(page.getByRole("status")).toHaveText(`joined chat:${broadcast} as drafts_${run}`);
  await expect(box).toHaveValue("half a thought");

  await box.fill("one");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await box.fill("two");
  await box.press("Enter");
  await expect(page.getByRole("listitem")).toHaveText([/: one$/, /: two$/]);
  await page.reload();
  await expect(box).toHaveValue("");

  await box.press("ArrowUp");
  await expect(box).toHaveValue("two");
  await box.press("ArrowUp");
  await expect(box).toHaveValue("one");
  await box.press("ArrowDown");
  await expect(box).toHaveValue("two");
  await box.press("ArrowDown");
  await expect(box).toHaveValue("");

  await page.context().close();
});

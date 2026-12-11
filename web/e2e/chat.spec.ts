import { type Browser, expect, type Page, test } from "@playwright/test";
import { Centrifuge } from "centrifuge";
import { signUp, unique } from "./accounts.ts";
import { chat, control } from "./stack.ts";

// One pixel that is red, then blue, for ever.
const blinking =
  "R0lGODlhAQABAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==";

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

  await from.getByLabel("Message", { exact: true }).fill(text);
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

/** The colour of the first name in the log. */
function nameColor(page: Page): Promise<string> {
  const name = page.locator(".chat-user").first();
  return name.evaluate((element) => getComputedStyle(element).color);
}

/** Types a message and presses Send. */
async function type(page: Page, text: string): Promise<void> {
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

/**
 * Replies, in a channel whose log has two messages: the quote, a click on it, and the parent's
 * deletion.
 */
async function checkReplies(
  broadcast: string,
  { alice, bob, moderator, guest }: Record<"alice" | "bob" | "moderator" | "guest", Page>,
  parentName: string,
): Promise<void> {
  const items = guest.getByRole("listitem");
  const answer = bob.getByRole("button", { name: `Reply to ${parentName}` });
  await type(alice, "who is here?");
  await answer.click();
  await expect(bob.locator(".chat-replying")).toContainText("who is here?");
  await expect(bob.getByLabel("Message", { exact: true })).toBeFocused();
  await type(bob, "me");
  await expect(bob.locator(".chat-replying")).toHaveCount(0);
  const quote = guest.locator(".chat-quote");
  await expect(quote).toHaveText(`↩ ${parentName}: who is here?`);
  await expect(guest.getByRole("button", { name: /^Reply to/ })).toHaveCount(0);

  // A click on the quote finds the parent and flashes it.
  await quote.click();
  expect(await items.nth(2).evaluate((row) => row.getAnimations().length)).toBe(1);

  // Deleting the parent empties the quote, live and after a reload, and keeps a reply back.
  await answer.click();
  const id = await items.nth(2).getAttribute("data-id");
  await rpcAs(moderator, "chat:delete", { channel: `chat:${broadcast}`, id });
  await expect(quote).toHaveText(`↩ ${parentName}: deleted`);
  await type(bob, "too late");
  await expect(bob.getByRole("alert")).toHaveText(
    "Not sent: the message you are replying to is gone",
  );
  await expect(bob.getByLabel("Message", { exact: true })).toHaveValue("too late");
  await expect(bob.locator(".chat-replying")).toBeVisible();
  await bob.getByRole("button", { name: "Cancel reply" }).click();
  await bob.getByRole("button", { name: "Send" }).click();
  // The parent stays as a placeholder until a reload.
  await expect(items).toHaveText([
    /: hello alice$/,
    /: from the mod$/,
    /: message deleted$/,
    /: me$/,
    /: too late$/,
  ]);
  for (const page of [guest, alice, bob]) await page.reload();
  await expect(items).toHaveText([/: hello alice$/, /: from the mod$/, /: me$/, /: too late$/]);
  await expect(quote).toHaveText(`↩ ${parentName}: deleted`);
}

test("accounts chat in a stream's channel, guests read it, and moderators delete", async ({
  browser,
}) => {
  // A channel and accounts of its own, so earlier runs' history does not show up.
  const run = unique();
  // Alice's own channel, so that its chat has her emote.
  const broadcast = `alice_${run}.hang`;
  const alice = await join(browser, broadcast, `alice_${run}`, "streamer");
  const added = await alice.request.post(`${control.webUrl}/api/channels/alice_${run}/emotes`, {
    data: { code: "Blink", image: blinking },
  });
  expect(added.status()).toBe(201);
  const bob = await join(browser, broadcast, `bob_${run}`);

  const there = await deliveryTime(alice, bob, "hello bob");
  const back = await deliveryTime(bob, alice, "hello alice");
  console.log(`chat delivery between two browsers: ${there} ms and ${back} ms`);
  expect(there).toBeLessThan(500);
  expect(back).toBeLessThan(500);

  const guest = await watch(browser, broadcast);
  await expect(guest.getByLabel("Message", { exact: true })).toBeDisabled();
  const items = guest.getByRole("listitem");
  await expect(items).toHaveText([/alice_\w+: hello bob$/, /bob_\w+: hello alice$/]);
  for (const item of await items.all()) {
    await expect(item).toHaveAttribute("data-received-at", /^\d{13}$/);
  }

  const moderator = await join(browser, broadcast, `mod_${run}`, "moderator");
  const id = await items.first().getAttribute("data-id");
  await rpcAs(moderator, "chat:delete", { channel: `chat:${broadcast}`, id });
  const late = await watch(browser, broadcast);
  // Pages that had the message on screen keep a placeholder, which a reload drops.
  await expect(late.getByRole("listitem")).toHaveText([/bob_\w+: hello alice$/]);
  for (const page of [alice, bob, guest]) {
    await expect(page.getByRole("listitem")).toHaveText([
      /alice_\w+: message deleted$/,
      /bob_\w+: hello alice$/,
    ]);
  }
  await expect(moderator.getByRole("listitem").first()).toHaveText(
    /alice_\w+: hello bob \(deleted\)$/,
  );
  for (const page of [alice, bob, guest, moderator]) {
    await page.reload();
    await expect(page.getByRole("listitem")).toHaveText([/bob_\w+: hello alice$/]);
  }

  // Roles show as badges, and a name has one colour on every page and after a reload.
  await type(moderator, "from the mod");
  await expect(items).toHaveText([/: hello alice$/, /: from the mod$/]);
  await expect(items.first().getByRole("img")).toHaveCount(0);
  await expect(items.last().getByRole("img", { name: "Moderator" })).toBeVisible();
  const seen = await nameColor(guest);
  // Not the text's own colour, so the token resolved.
  expect(seen).not.toBe(await items.first().evaluate((row) => getComputedStyle(row).color));
  expect(await nameColor(bob)).toBe(seen);
  await guest.reload();
  await expect(items).toHaveCount(2);
  expect(await nameColor(guest)).toBe(seen);

  await checkReplies(broadcast, { alice, bob, moderator, guest }, `alice_${run}`);

  // A message that names a viewer is highlighted for them, and not for its sender or a guest.
  // Known shortcodes show as emoji, and the channel's codes as its emotes.
  await type(alice, `@BOB_${run} meet @alice_${run} :fire: :no_such_emoji: Blink Blink123`);
  await expect(bob.locator("li.mentions-viewer")).toHaveCount(1);
  // Besides Bob's reply to her.
  await expect(alice.getByRole("listitem")).toHaveCount(5);
  await expect(alice.locator("li.mentions-viewer")).toHaveText([/: me$/]);
  await expect(items).toHaveCount(5);
  await expect(guest.locator("li.mentions-viewer")).toHaveCount(0);
  const row = guest.getByRole("listitem").last();
  await expect(row).toContainText("🔥 :no_such_emoji:  Blink123");
  const emote = row.getByRole("img", { name: "Blink" });
  await expect(emote).toHaveAttribute("title", "Blink");
  await expect(emote).toHaveAttribute("src", /^\/api\/emotes\//);

  // With reduced motion, an animated emote stands on its first frame, red.
  await guest.emulateMedia({ reducedMotion: "reduce" });
  const still = row.locator("canvas.chat-emote");
  await expect
    .poll(() =>
      still.evaluate((canvas: HTMLCanvasElement) => [
        ...(canvas.getContext("2d")?.getImageData(0, 0, 1, 1).data ?? []),
      ]),
    )
    .toEqual([255, 0, 0, 255]);

  // An image that does not load leaves its code.
  await guest.emulateMedia({ reducedMotion: "no-preference" });
  await guest.route("**/api/emotes/**", (route) => route.abort());
  await guest.reload();
  await expect(row).toContainText("🔥 :no_such_emoji: Blink Blink123");
  await expect(row.getByRole("img", { name: "Blink" })).toHaveCount(0);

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
  await expect(tab.getByLabel("Message", { exact: true })).toHaveValue("second");
  // Joining again shows the wait before sending.
  await tab.reload();
  await expect(blocked(tab)).toHaveText(/^Slow mode: you can send again in \d+s\.$/);

  await rpcAs(moderator, "chat:slow", { channel, seconds: 0 });
  await expect(blocked(alice)).toHaveCount(0);
  await expect(alice.locator(".chat-rule")).toHaveCount(0);

  // A blocked word is refused with its own message.
  await type(alice, "an e2eblockedword here");
  await expect(alice.getByRole("alert")).toHaveText(/blocked word/);
  await expect(alice.getByLabel("Message", { exact: true })).toHaveValue("an e2eblockedword here");

  // A time-out and a ban stop sending at once, and lifting them starts it again.
  const user = await accountId(alice);
  await rpcAs(moderator, "chat:timeout", { channel, user_id: user, seconds: 120 });
  await expect(blocked(alice)).toHaveText(/^You are timed out for another (2m|1m \d+s)\.$/);
  await expect(send(alice)).toBeDisabled();
  await rpcAs(moderator, "chat:ban", { channel, user_id: user });
  await expect(blocked(alice)).toHaveText("You are banned from this channel.");
  await expect(alice.getByLabel("Message", { exact: true })).toBeDisabled();
  await rpcAs(moderator, "chat:unban", { channel, user_id: user });
  await expect(blocked(alice)).toHaveCount(0);
  await type(alice, "back");
  await expect(alice.getByRole("listitem")).toHaveText([/: first$/, /: back$/]);

  for (const page of [alice, moderator]) await page.context().close();
});

test("a draft survives a reload, and Up recalls sent messages", async ({ browser }) => {
  const run = unique();
  const broadcast = `drafts-${run}.hang`;
  const page = await join(browser, broadcast, `drafts_${run}`);
  const box = page.getByLabel("Message", { exact: true });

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

test("the picker puts an emote and an emoji into the send box, and remembers them", async ({
  browser,
}) => {
  const run = unique();
  const name = `alice_${run}`;
  const broadcast = `${name}.hang`;
  const alice = await join(browser, broadcast, name, "streamer");
  const added = await alice.request.post(`${control.webUrl}/api/channels/${name}/emotes`, {
    data: { code: "Blink", image: blinking },
  });
  expect(added.status()).toBe(201);
  // The page reads the channel's emotes when it opens.
  await alice.reload();
  await expect(alice.getByRole("status")).toHaveText(`joined chat:${broadcast} as ${name}`);

  const box = alice.getByLabel("Message");
  const open = alice.getByRole("button", { name: "Emoji and emotes" });
  const picker = alice.getByRole("dialog", { name: "Emoji and emotes" });
  const search = picker.getByRole("searchbox", { name: "Search emoji and emotes" });
  await box.fill("hello");
  await open.click();
  await expect(open).toHaveAttribute("aria-expanded", "true");
  await expect(search).toBeFocused();

  // Search finds an emote by its code, and a click puts it in at the cursor, as a word.
  await search.fill("blin");
  await picker.getByRole("button", { name: "Blink", exact: true }).click();
  await expect(picker).toHaveCount(0);
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("hello Blink ");

  // It finds an emoji by a keyword of its name, and Escape closes the picker with the focus back.
  await open.click();
  await search.fill("flame");
  await picker.getByRole("button", { name: "fire", exact: true }).click();
  await expect(box).toHaveValue("hello Blink 🔥");
  await open.click();
  await alice.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(box).toBeFocused();

  // Both come back as recent picks, newest first, from localStorage.
  await alice.reload();
  await open.click();
  await expect(picker.getByRole("heading", { name: "Recent" })).toBeVisible();
  const recent = picker.getByRole("heading", { name: "Recent" }).locator("xpath=..");
  await expect(recent.getByRole("button")).toHaveText(["🔥", ""]);
  await expect(recent.getByRole("button", { name: "Blink", exact: true })).toBeVisible();
  // The keyboard reaches a pick from the search: Down, then Enter.
  await search.fill("fire");
  await search.press("ArrowDown");
  await expect(picker.getByRole("button", { name: "fire", exact: true })).toBeFocused();
  await alice.keyboard.press("Enter");
  await expect(box).toHaveValue("hello Blink 🔥🔥");
  expect(await alice.evaluate(() => localStorage.getItem("zaal-chat-recent"))).toBe(
    JSON.stringify([
      { kind: "emoji", value: "🔥" },
      { kind: "emote", value: "Blink" },
    ]),
  );

  // Sending shows both in the log.
  await box.press("Enter");
  const row = alice.getByRole("listitem").last();
  await expect(row).toContainText("🔥🔥");
  await expect(row.getByRole("img", { name: "Blink" })).toBeVisible();

  // It stays inside the chat column at its narrowest, and on a phone.
  for (const width of [260, 390]) {
    await alice.setViewportSize({ width, height: 640 });
    await open.click();
    const frame = await picker.boundingBox();
    expect(frame?.x).toBeGreaterThanOrEqual(0);
    expect((frame?.x ?? 0) + (frame?.width ?? 0)).toBeLessThanOrEqual(width);
    expect(frame?.y).toBeGreaterThanOrEqual(0);
    await alice.keyboard.press("Escape");
  }

  // A message cannot pass the limit: a pick that would not fit is refused, and says so.
  await box.fill("x".repeat(500));
  await open.click();
  await search.fill("fire");
  await picker.getByRole("button", { name: "fire", exact: true }).click();
  await expect(picker).toContainText("No room");
  await expect(box).toHaveValue("x".repeat(500));

  await alice.context().close();
});

test("Tab completes names, emoji and emotes without sending", async ({ browser }) => {
  const run = unique();
  const name = `alice_${run}`;
  const broadcast = `${name}.hang`;
  const alice = await join(browser, broadcast, name, "streamer");
  const added = await alice.request.post(`${control.webUrl}/api/channels/${name}/emotes`, {
    data: { code: "Blink", image: blinking },
  });
  expect(added.status()).toBe(201);
  const bob = await join(browser, broadcast, `bob_${run}`);
  await type(bob, "hi all");
  await alice.reload();
  await expect(alice.getByRole("listitem")).toHaveText([/: hi all$/]);

  const box = alice.getByLabel("Message");
  const options = alice.getByRole("option");
  const items = alice.getByRole("listitem");

  // "@" and letters suggest those who spoke, as a combobox; Tab accepts and the box keeps going.
  await box.fill("@bo");
  await expect(box).toHaveRole("combobox");
  await expect(box).toHaveAttribute("aria-expanded", "true");
  await expect(options).toHaveText([`@bob_${run}`]);
  await expect(options).toHaveAttribute("aria-selected", "true");
  await expect(box).toHaveAttribute(
    "aria-activedescendant",
    (await options.getAttribute("id")) ?? "",
  );
  await box.press("Tab");
  await expect(box).toHaveValue(`@bob_${run} `);
  await expect(box).toBeFocused();
  await expect(box).toHaveAttribute("aria-expanded", "false");

  // ":" and letters suggest emoji; Enter accepts one and does not send.
  await box.pressSequentially(":fir");
  await expect(options.first()).toHaveAccessibleName("🔥 :fire:");
  await box.press("Enter");
  await expect(box).toHaveValue(`@bob_${run} 🔥 `);
  await expect(items).toHaveCount(1);

  // A bare word suggests emotes but offers them only: Enter still sends what was typed.
  await box.fill("Bl");
  await expect(options).toHaveText(["Blink"]);
  await expect(options).toHaveAttribute("aria-selected", "false");
  await expect(box).not.toHaveAttribute("aria-activedescendant", /.+/);
  await box.press("Enter");
  await expect(items).toHaveText([/: hi all$/, /: Bl$/]);
  // Down chooses, and Enter then accepts; Tab accepts the first.
  await box.fill("Bl");
  await box.press("ArrowDown");
  await expect(options).toHaveAttribute("aria-selected", "true");
  await box.press("Enter");
  await expect(box).toHaveValue("Blink ");
  await expect(items).toHaveCount(2);
  await box.fill("Bl");
  await box.press("Tab");
  await expect(box).toHaveValue("Blink ");

  // Escape closes the list before it cancels a reply. Tab moves on when nothing is offered.
  await alice.getByRole("button", { name: `Reply to bob_${run}` }).click();
  await box.fill("@bo");
  await expect(options).toHaveCount(1);
  await box.press("Escape");
  await expect(options).toHaveCount(0);
  await expect(alice.locator(".chat-replying")).toBeVisible();
  await box.press("Escape");
  await expect(alice.locator(".chat-replying")).toHaveCount(0);
  await box.fill("nothing to complete");
  await box.press("Tab");
  await expect(box).not.toBeFocused();

  // A completion that would pass 500 characters is not made.
  await box.fill(`${"x".repeat(496)} @b`);
  await expect(options).toHaveCount(1);
  await box.press("Tab");
  await expect(box).toHaveValue(`${"x".repeat(496)} @b`);

  // The list stays inside the narrowest column and a phone.
  for (const width of [260, 390]) {
    await alice.setViewportSize({ width, height: 640 });
    await box.fill("@bo");
    const frame = await alice.getByRole("listbox").boundingBox();
    expect(frame?.x).toBeGreaterThanOrEqual(0);
    expect((frame?.x ?? 0) + (frame?.width ?? 0)).toBeLessThanOrEqual(width);
  }

  for (const page of [alice, bob]) await page.context().close();
});

test("a name or mention opens a card with the user's latest messages, for guests too", async ({
  browser,
}) => {
  const run = unique();
  const broadcast = `card_${run}.hang`;
  const name = `alice_${run}`;
  const alice = await join(browser, broadcast, name);
  for (const text of ["one", "two", "three"]) await type(alice, text);
  const bob = await join(browser, broadcast, `bob_${run}`);
  await type(bob, `hello @${name.toUpperCase()}`);

  const guest = await watch(browser, broadcast);
  await expect(guest.getByRole("listitem")).toHaveCount(4);
  await guest.getByRole("button", { name }).first().click();
  const card = guest.getByRole("dialog", { name });
  await expect(card.getByRole("listitem")).toHaveText([/three$/, /two$/, /one$/]);

  // Focus cannot leave it, and Escape closes it and gives the focus back.
  for (let i = 0; i < 6; i++) {
    await guest.keyboard.press("Tab");
    expect(await card.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
  }
  await guest.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await expect(guest.getByRole("button", { name }).first()).toBeFocused();

  // A mention finds the account by name, in any letter case.
  await guest.getByRole("button", { name: `@${name.toUpperCase()}` }).click();
  await expect(card.getByRole("listitem")).toHaveText([/three$/, /two$/, /one$/]);
  await card.getByRole("button", { name: "Close" }).click();
  await expect(card).toBeHidden();
});

test("the settings menu changes how the log looks, and highlight words work like mentions", async ({
  browser,
}) => {
  const run = unique();
  const broadcast = `settings_${run}.hang`;
  const alice = await join(browser, broadcast, `alice_${run}`);
  const bob = await join(browser, broadcast, `bob_${run}`);
  await type(bob, "first banana");
  await type(bob, "second");
  const log = alice.locator("#log");
  const rows = alice.getByRole("listitem");
  await expect(rows).toHaveCount(2);

  // Today's look, with colours: times shown, no highlight, names in their colour.
  await expect(alice.locator(".chat-time").first()).toBeVisible();
  await expect(log).toHaveClass(/size-medium/);
  await expect(alice.locator("li.mentions-viewer")).toHaveCount(0);
  const colored = await nameColor(alice);
  expect(colored).not.toBe(await rows.first().evaluate((row) => getComputedStyle(row).color));

  await alice.getByRole("button", { name: "Chat settings" }).click();
  const menu = alice.getByRole("dialog", { name: "Chat settings" });
  await menu.getByLabel("Text size").selectOption("large");
  await menu.getByLabel("Show timestamps").uncheck();
  await menu.getByLabel("Compact rows").check();
  await menu.getByLabel("Alternate row backgrounds").check();
  await menu.getByLabel("Name colours").uncheck();
  await menu.getByLabel("Highlight words").fill("Banana, zzz");
  await expect(log).toHaveClass(/size-large/);
  await expect(alice.locator(".chat-time").first()).toBeHidden();
  expect(await nameColor(alice)).toBe(
    await rows.first().evaluate((r) => getComputedStyle(r).color),
  );
  await expect(alice.locator("li.mentions-viewer")).toHaveText([/first banana$/]);
  // Alternate rows differ, and a highlighted one keeps its highlight.
  const background = (index: number) =>
    rows.nth(index).evaluate((row) => getComputedStyle(row).backgroundColor);
  expect(await background(1)).not.toBe("rgba(0, 0, 0, 0)");

  // Escape closes the menu and gives the focus back; the choices outlive a reload.
  await alice.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(alice.getByRole("button", { name: "Chat settings" })).toBeFocused();
  await alice.reload();
  await expect(rows).toHaveCount(2);
  await expect(log).toHaveClass(/size-large/);
  await expect(log).toHaveClass(/compact/);
  await expect(alice.locator("li.mentions-viewer")).toHaveText([/first banana$/]);
  await alice.getByRole("button", { name: "Chat settings" }).click();
  await expect(menu.getByLabel("Highlight words")).toHaveValue("Banana, zzz");
  await expect(menu.getByText("No one is hidden.")).toBeVisible();
});

test("hiding a user removes their messages and replies to them for this viewer, in every channel", async ({
  browser,
}) => {
  const run = unique();
  const broadcast = `hide_${run}.hang`;
  const [alice, bob, carol] = [`alice_${run}`, `bob_${run}`, `carol_${run}`];
  const viewer = await join(browser, broadcast, alice);
  const pageBob = await join(browser, broadcast, bob);
  const pageCarol = await join(browser, broadcast, carol);
  await type(viewer, "alice here");
  await type(pageBob, "bob speaking");
  await expect(pageCarol.getByRole("listitem")).toHaveCount(2);
  await pageCarol.getByRole("button", { name: `Reply to ${bob}` }).click();
  await type(pageCarol, "carol answers bob");
  await type(pageCarol, "carol on her own");
  const rows = viewer.getByRole("listitem");
  await expect(rows).toHaveCount(4);

  // The viewer's own card has nothing to hide.
  const card = viewer.getByRole("dialog");
  await viewer.getByRole("button", { name: alice }).first().click();
  await expect(card.getByRole("listitem")).toHaveCount(1);
  await expect(card.getByRole("button", { name: /messages$/ })).toHaveCount(0);
  await card.getByRole("button", { name: "Close" }).click();

  await viewer.getByRole("button", { name: bob }).first().click();
  await card.getByRole("button", { name: "Hide messages" }).click();
  await expect(card.getByRole("button", { name: "Show messages" })).toBeVisible();
  await card.getByRole("button", { name: "Close" }).click();
  // Bob's message and carol's reply to it are gone, and so is what bob sends next.
  await expect(rows).toHaveText([/alice here$/, /carol on her own$/]);
  await type(pageBob, "bob again");
  await type(pageCarol, "carol once more");
  await expect(rows).toHaveText([/alice here$/, /carol on her own$/, /carol once more$/]);
  // Nobody else is affected.
  await expect(pageCarol.getByRole("listitem")).toHaveCount(6);

  // The choice is kept across reloads and other channels, and the menu undoes it.
  await viewer.reload();
  await expect(rows).toHaveText([/alice here$/, /carol on her own$/, /carol once more$/]);
  const elsewhere = `other_${run}.hang`;
  await viewer.goto(`${control.webUrl}/chat.html?broadcast=${elsewhere}`);
  await expect(viewer.getByRole("status")).toHaveText(`joined chat:${elsewhere} as ${alice}`);
  await viewer.getByRole("button", { name: "Chat settings" }).click();
  await viewer.getByRole("button", { name: `Show messages from ${bob} again` }).click();
  await expect(viewer.getByText("No one is hidden.")).toBeVisible();
  await viewer.goto(`${control.webUrl}/chat.html?broadcast=${broadcast}`);
  await expect(viewer.getByRole("listitem")).toHaveCount(6);
});

test("moderators delete, time out and ban from the chat column, and viewers have no controls", async ({
  browser,
}) => {
  const run = unique();
  const broadcast = `modinline_${run}.hang`;
  const channel = `chat:${broadcast}`;
  const [alice, bob, mod, boss] = ["alice", "bob", "mod", "boss"].map((who) => `${who}_${run}`);
  const pageAlice = await join(browser, broadcast, alice);
  const pageBob = await join(browser, broadcast, bob);
  const pageMod = await join(browser, broadcast, mod, "moderator");
  await type(pageAlice, "hello");
  await type(pageBob, "unwanted");
  await expect(pageMod.getByRole("listitem")).toHaveCount(2);

  // Viewers see no controls, and the service refuses their calls.
  await expect(pageBob.getByRole("button", { name: /^Delete message/ })).toHaveCount(0);
  await pageBob.getByRole("button", { name: alice }).first().click();
  await expect(pageBob.getByRole("dialog").getByRole("listitem")).toHaveCount(1);
  await expect(
    pageBob.getByRole("dialog").getByRole("heading", { name: "Moderation" }),
  ).toHaveCount(0);
  await pageBob.keyboard.press("Escape");
  const id = await pageBob.getByRole("listitem").last().getAttribute("data-id");
  await expect(rpcAs(pageBob, "chat:delete", { channel, id })).rejects.toMatchObject({ code: 403 });
  await expect(
    rpcAs(pageBob, "chat:timeout", { channel, user_id: await accountId(pageAlice), seconds: 60 }),
  ).rejects.toMatchObject({ code: 403 });

  // Delete asks for nothing. Moderators see the text struck through, viewers a placeholder, and a
  // page opened later does not have it.
  await pageMod.getByRole("button", { name: `Delete message from ${bob}` }).click();
  const gone = pageMod.getByRole("listitem").last();
  await expect(gone).toHaveClass(/deleted/);
  await expect(gone).toContainText("unwanted (deleted)");
  for (const page of [pageAlice, pageBob]) {
    await expect(page.getByRole("listitem").last()).toContainText(`${bob}: message deleted`);
    await expect(page.getByRole("listitem").last()).not.toContainText("unwanted");
  }
  await expect(pageMod.getByRole("button", { name: `Delete message from ${bob}` })).toHaveCount(0);
  const late = await watch(browser, broadcast);
  await expect(late.getByRole("listitem")).toHaveText([/alice_\w+: hello$/]);

  // A time-out from a preset has no confirmation, and the viewer is stopped at once.
  await pageMod.getByRole("button", { name: alice }).first().click();
  const card = pageMod.getByRole("dialog");
  await expect(card.getByRole("heading", { name: "Moderation" })).toBeVisible();
  await card.getByRole("button", { name: "Time out for 10 minutes" }).click();
  await expect(card.getByRole("status")).toHaveText(`Timed out ${alice} for 10 minutes.`);
  await expect(card).toContainText("Timed out until");
  await expect(pageAlice.locator(".chat-blocked")).toHaveText(/^You are timed out for another/);
  await card.getByRole("button", { name: "Lift time-out" }).click();
  await expect(card.getByRole("button", { name: "Lift time-out" })).toHaveCount(0);
  await expect(pageAlice.locator(".chat-blocked")).toHaveCount(0);

  // A custom length, whole and in range.
  await card.getByLabel("Custom length").fill("0");
  await expect(card.getByRole("button", { name: "Time out", exact: true })).toBeDisabled();
  await expect(card).toContainText("Choose a whole length");
  await card.getByLabel("Custom length").fill("90");
  await card.getByRole("button", { name: "Time out", exact: true }).click();
  await expect(card.getByRole("status")).toHaveText(`Timed out ${alice} for 90 minutes.`);
  await card.getByRole("button", { name: "Lift time-out" }).click();
  await expect(card.getByRole("button", { name: "Lift time-out" })).toHaveCount(0);

  // A ban asks first; cancelling bans no one.
  await card.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(card).toContainText(`Ban ${alice} from this channel?`);
  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(pageAlice.getByLabel("Message", { exact: true })).toBeEnabled();
  await card.getByRole("button", { name: "Ban", exact: true }).click();
  await card.getByRole("button", { name: "Confirm ban" }).click();
  await expect(card).toContainText("Banned from this channel.");
  await expect(pageAlice.locator(".chat-blocked")).toHaveText("You are banned from this channel.");
  await expect(pageAlice.getByLabel("Message", { exact: true })).toBeDisabled();
  await card.getByRole("button", { name: "Unban" }).click();
  await expect(card.getByRole("button", { name: "Unban" })).toHaveCount(0);
  await expect(pageAlice.getByLabel("Message", { exact: true })).toBeEnabled();
  await pageMod.keyboard.press("Escape");

  // Moderators cannot act on themselves: their own card has no controls.
  await type(pageMod, "from the mod");
  await pageMod.getByRole("button", { name: mod }).first().click();
  await expect(card.getByRole("heading", { name: "Moderation" })).toHaveCount(0);
  await pageMod.keyboard.press("Escape");

  // Every action is in the admin's audit log.
  const pageBoss = await open(browser);
  await signUp(pageBoss, boss, "admin");
  await pageBoss.goto(`${control.webUrl}/moderate.html?broadcast=${broadcast}`);
  const log = pageBoss.getByRole("list", { name: "Audit log" }).getByRole("listitem");
  await expect(log.filter({ hasText: ` in ${channel}` })).toHaveText([
    new RegExp(`${mod} unbanned ${alice} in`),
    new RegExp(`${mod} banned ${alice} in`),
    new RegExp(`${mod} unbanned ${alice} in`),
    new RegExp(`${mod} timed out ${alice} until`),
    new RegExp(`${mod} unbanned ${alice} in`),
    new RegExp(`${mod} timed out ${alice} until`),
    new RegExp(`${mod} deleted a message from ${bob} in`),
  ]);
});

// One grey pixel, as controld sends an image.
const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAMLCwgAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==";

/** Answers every link preview asked for on the page, and returns the links, as they come. */
async function fakePreviews(page: Page): Promise<string[]> {
  const links: string[] = [];
  await page.route("**/api/preview?*", (route) => {
    const link = new URL(route.request().url()).searchParams.get("url") ?? "";
    links.push(link);
    return route.fulfill({
      json: { site: "example.com", title: `About ${link}`, description: "Words", image: pixel },
    });
  });
  return links;
}

test("a link shows what it leads to, only once hovered and only to accounts", async ({
  browser,
}) => {
  const broadcast = `links_${unique()}.hang`;
  const alice = await join(browser, broadcast, `alice_${unique()}`);
  // Nothing answers for this one: controld refuses to look at its own machine.
  const local = control.healthUrl;
  await type(alice, local);
  const card = alice.getByRole("tooltip");
  await alice.getByRole("link", { name: local }).hover();
  await expect(card).toContainText("127.0.0.1");
  await expect(card).toContainText("This link has no preview.");

  const links = await fakePreviews(alice);
  const [one, two] = ["https://example.com/one", "https://example.com/two"];
  await type(alice, `${one} and ${two}`);
  await alice.getByRole("link", { name: one }).hover();
  await expect(card).toContainText(`About ${one}`);
  await expect(card.locator("img")).toHaveJSProperty("naturalWidth", 1);
  expect(links).toEqual([one]);
  // Off the link and onto its card, which stays, and off that, which closes it.
  await card.hover();
  await alice.waitForTimeout(400);
  await expect(card).toBeVisible();
  await alice.mouse.move(0, 0);
  await expect(card).toBeHidden();

  // From the keyboard, and Escape closes it.
  await alice.getByRole("link", { name: one }).focus();
  await alice.keyboard.press("Tab");
  await expect(card).toContainText(`About ${two}`);
  await alice.keyboard.press("Escape");
  await expect(card).toBeHidden();

  const guest = await watch(browser, broadcast);
  const asked = await fakePreviews(guest);
  await guest.getByRole("link", { name: one }).hover();
  await guest.waitForTimeout(600);
  await expect(guest.getByRole("tooltip")).toBeHidden();
  expect(asked).toEqual([]);
});

test("holding a finger on a link shows what it leads to, without opening it", async ({
  browser,
}) => {
  const broadcast = `press_${unique()}.hang`;
  const alice = await join(browser, broadcast, `alice_${unique()}`);
  await fakePreviews(alice);
  const href = "https://example.com/held";
  await type(alice, href);
  const card = alice.getByRole("tooltip");
  const box = await alice.getByRole("link", { name: href }).boundingBox();
  if (!box) throw new Error("the link is not shown");
  const finger = await alice.context().newCDPSession(alice);
  await finger.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const down = (x: number, y: number) =>
    finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  const up = () => finger.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

  await down(box.x + 20, box.y + 5);
  await expect(card).toContainText(`About ${href}`);
  await up();
  await alice.waitForTimeout(400);
  await expect(card).toBeVisible();
  expect(alice.context().pages()).toHaveLength(1);

  await down(5, 5);
  await up();
  await expect(card).toBeHidden();
});

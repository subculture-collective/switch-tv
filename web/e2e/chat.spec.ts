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

/** Deletes a message as the account signed in on the page. */
async function deleteAs(page: Page, channel: string, id: string): Promise<void> {
  const { token } = await page.evaluate(async () => (await fetch("/api/chat/token")).json());
  const client = new Centrifuge(chat.gatewayUrl, { token });
  client.connect();
  try {
    await client.rpc("chat:delete", { channel, id });
  } finally {
    client.disconnect();
  }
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
  await deleteAs(moderator, `chat:${broadcast}`, id as string);
  const late = await watch(browser, broadcast);
  for (const page of [alice, bob, guest, moderator, late]) {
    await expect(page.getByRole("listitem")).toHaveText([/bob_\w+: hello alice$/]);
  }

  for (const page of [alice, bob, guest, moderator, late]) await page.context().close();
});

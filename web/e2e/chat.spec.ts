import { type Browser, expect, type Page, test } from "@playwright/test";

async function join(browser: Browser, broadcast: string, name: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`/chat.html?broadcast=${broadcast}&name=${name}`);
  await expect(page.getByRole("status")).toHaveText(`joined chat:${broadcast} as ${name}`);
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

test("two browsers chat in a stream's channel, and a late one gets the history", async ({
  browser,
}) => {
  // A channel of its own, so earlier runs' history does not show up.
  const broadcast = `chat-${Date.now()}.hang`;
  const alice = await join(browser, broadcast, "alice");
  const bob = await join(browser, broadcast, "bob");

  const there = await deliveryTime(alice, bob, "hello bob");
  const back = await deliveryTime(bob, alice, "hello alice");
  console.log(`chat delivery between two browsers: ${there} ms and ${back} ms`);
  expect(there).toBeLessThan(500);
  expect(back).toBeLessThan(500);

  const carol = await join(browser, broadcast, "carol");
  const items = carol.getByRole("listitem");
  await expect(items).toHaveText([/alice: hello bob$/, /bob: hello alice$/]);
  for (const item of await items.all()) {
    await expect(item).toHaveAttribute("data-received-at", /^\d{13}$/);
  }

  for (const page of [alice, bob, carol]) await page.context().close();
});

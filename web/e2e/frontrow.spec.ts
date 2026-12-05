// The front row end to end: a streamer goes on stage in a local LiveKit, and viewers of
// their stream take the front-row seats (two in this stack) and watch the room directly.
// The next viewer stays on MoQ until a seat comes free.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { control, frontRowSeats, webUrl } from "./stack.ts";

async function viewer(browser: Browser, broadcast: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${webUrl}/?broadcast=${broadcast}`);
  await expect(page.locator("#status")).toHaveText(/^live/);
  return page;
}

/** Takes a seat on the watch page and waits for the room's video to play. */
async function takeSeat(page: Page) {
  // The page asks every 5 s; LiveKit's list of live rooms is up to 2 s old.
  await page.getByRole("button", { name: "Watch from the front row" }).click({ timeout: 15_000 });
  await expect(page.locator("#status")).toHaveText(/^stage/, { timeout: 15_000 });
  await expect
    .poll(() =>
      page
        .locator("#player video")
        .first()
        .evaluate((v: HTMLVideoElement) => v.videoWidth),
    )
    .toBeGreaterThan(0);
  await expect(page.locator("#player canvas")).toHaveCount(0);
}

test("viewers fill the front row, and the next one stays on MoQ", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const streamer = `fr_${unique()}`;
  const broadcast = `${streamer.toLowerCase()}.hang`;
  await signUp(page, streamer, "streamer");
  await page.goto(`${control.webUrl}/stage.html`);
  await page.getByRole("button", { name: "Join my stage" }).click();
  await expect(page.getByRole("status")).toHaveText(`on stage in ${streamer.toLowerCase()}`);

  const first = await viewer(browser, broadcast);
  // The player reports the front row to the QoE collector, which takes it.
  const reported = first.waitForResponse(
    (r) =>
      r.url().endsWith("/api/qoe") &&
      r.status() === 204 &&
      (r.request().postData() ?? "").includes('"type":"tier","tier":"stage","reason":"seat"'),
    { timeout: 30_000 },
  );
  await takeSeat(first);
  await reported;

  const others: Page[] = [];
  for (let i = 1; i < frontRowSeats; i++) {
    others.push(await viewer(browser, broadcast));
    await takeSeat(others[i - 1]);
  }

  // The front row is full: no offer, and the page stays on MoQ.
  const next = await viewer(browser, broadcast);
  await next.waitForTimeout(7_000);
  await expect(next.getByRole("button", { name: "Watch from the front row" })).toBeHidden();
  await expect(next.locator("#status")).toHaveText(/^live/);
  const full = await next.request.post(`${webUrl}/api/stage/front-row`, {
    data: { broadcast },
  });
  expect(full.status()).toBe(409);
  expect(await full.json()).toEqual({ error: "the front row is full" });

  // A viewer who leaves gives their seat back, and the next one gets it.
  await first.getByRole("button", { name: "Leave the front row" }).click();
  await expect(first.locator("#status")).toHaveText(/^live/);
  await takeSeat(next);
});

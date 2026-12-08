// Reports (#265): a viewer reports a channel or a past broadcast from the "more" menu; signed-out
// viewers are asked to sign in; the confirmation says nothing of an outcome; moderators read the
// open reports on the console.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { control } from "./stack.ts";

async function account(browser: Browser, name: string, role?: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signUp(page, name, role);
  return page;
}

test("viewers report a channel and a past broadcast, and moderators read the reports", async ({
  browser,
}) => {
  const run = unique();
  const [streamer, viewer, mod] = ["chan", "view", "mod"].map((who) => `${who}_${run}`);
  await account(browser, streamer, "streamer");
  const alice = await account(browser, viewer);
  const stream = `${streamer}.hang`;
  const recording = "20260101T120000Z";
  await alice.route("**/api/vods?*", (route) =>
    route.fulfill({
      json: {
        recordings: [
          {
            id: recording,
            started_at: "2026-01-01T12:00:00Z",
            duration_ms: 60_000,
            playlist: "x",
          },
        ],
      },
    }),
  );

  // Signed out: asked to sign in.
  const guest = await (await browser.newContext()).newPage();
  await guest.goto(`${control.webUrl}/?broadcast=${stream}`);
  await guest.getByRole("button", { name: `More about ${streamer}` }).click();
  await guest.getByRole("menuitem", { name: "Report" }).click();
  await expect(guest.getByRole("link", { name: "Sign in" })).toBeVisible();

  // The channel.
  await alice.goto(`${control.webUrl}/?broadcast=${stream}`);
  await alice.getByRole("button", { name: `More about ${streamer}` }).click();
  await alice.getByRole("menuitem", { name: "Report" }).click();
  const form = alice.getByRole("dialog", { name: `Report ${streamer}` });
  await expect(form.getByRole("button", { name: "Send report" })).toBeDisabled();
  await form.getByLabel("Reason").selectOption("spam");
  await form.getByLabel("Note (optional)").fill("selling followers");
  await form.getByRole("button", { name: "Send report" }).click();
  await expect(alice.getByRole("status").filter({ hasText: "Thanks" })).toHaveText(
    "Thanks for letting us know.",
  );
  await alice.getByRole("button", { name: "Close" }).click();

  // A past broadcast.
  await alice.goto(`${control.webUrl}/channel.html?name=${stream.replace(".hang", "")}&tab=videos`);
  await alice
    .locator(".channel-video")
    .getByRole("button", { name: /More about the broadcast/ })
    .click();
  await alice.getByRole("menuitem", { name: "Report" }).click();
  await alice.getByLabel("Reason").selectOption("other");
  await alice.getByRole("button", { name: "Send report" }).click();
  await expect(alice.getByRole("status").filter({ hasText: "Thanks" })).toBeVisible();

  // Viewers cannot read them; moderators can.
  expect((await alice.request.get(`${control.webUrl}/api/reports`)).status()).toBe(403);
  const moderator = await account(browser, mod, "moderator");
  await moderator.goto(`${control.webUrl}/moderate.html?broadcast=${stream}`);
  const reports = moderator.getByRole("list", { name: "Open reports" }).getByRole("listitem");
  await expect(reports).toHaveCount(2);
  await expect(reports.nth(0)).toContainText(
    `${viewer} reported broadcast ${stream}, ${recording}: Something else`,
  );
  await expect(reports.nth(1)).toContainText(
    `${viewer} reported channel ${streamer}: Spam or scam selling followers`,
  );
});

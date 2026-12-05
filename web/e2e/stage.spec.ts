// Stage rooms end to end: a streamer makes an invite link, two guests open it in
// browsers of their own and join a local LiveKit, and each sees and hears the other.
// The guests' cameras are canvases with the wall clock burned in as a barcode (the
// layout burned.ts reads), so each guest measures the other's video delay. Their
// microphones are Chromium's fake device.
import { expect, test } from "@playwright/test";
import { signUp, unique } from "./accounts.ts";
import { guest, sees } from "./guests.ts";
import { control } from "./stack.ts";

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

test("a streamer invites two guests, who see each other within 300 ms", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const streamer = `st_${unique()}`;
  await signUp(page, streamer, "streamer");
  await page.goto(`${control.webUrl}/stage.html`);
  await expect(page.getByRole("status")).toHaveText(`signed in as ${streamer}`);
  await page.getByRole("button", { name: "Make an invite link" }).click();
  await expect(page.getByRole("status")).toHaveText(/^invite link made/);
  const invite = await page.getByLabel("Invite link").inputValue();
  expect(invite).toMatch(/\/stage\.html#invite=[\w-]{43}$/);

  // Without a valid invite there is no token, and LiveKit admits no one without one.
  const stranger = await browser.newContext();
  const refused = await stranger.newPage();
  await refused.goto(invite.replace(/=.*/, `=${"A".repeat(43)}`));
  await refused.getByLabel("Your name").fill("stranger");
  await refused.getByRole("button", { name: "Join with camera and microphone" }).click();
  await expect(refused.getByRole("status")).toHaveText(
    "this invite is unknown, revoked or expired",
  );
  await expect(refused.locator("figure")).toHaveCount(0);
  await stranger.close();

  const a = await guest(browser, invite, "guest_a");
  const b = await guest(browser, invite, "guest_b");
  await sees(a, "guest_b (guest)");
  await sees(b, "guest_a (guest)");

  // Let the encoders settle, then sample 10 s of frames each way.
  await a.waitForTimeout(3_000);
  await a.evaluate(() => window.measureStage("guest_b"));
  await b.evaluate(() => window.measureStage("guest_a"));
  await a.waitForTimeout(10_000);
  const result: Record<string, { frames: number; size: string; median: number; p95: number }> = {};
  for (const [direction, viewer, from] of [
    ["guest_a → guest_b", b, "guest_a"],
    ["guest_b → guest_a", a, "guest_b"],
  ] as const) {
    const delays = (await viewer.evaluate((name) => window.stageDelays[name], from)).sort(
      (x, y) => x - y,
    );
    // The tiles are small, so LiveKit's adaptive stream sends a low simulcast layer.
    const size = await viewer
      .locator("figure:not(.local)", { hasText: `${from} (guest)` })
      .locator("video")
      .evaluate((v: HTMLVideoElement) => `${v.videoWidth}x${v.videoHeight}`);
    result[direction] = {
      frames: delays.length,
      size,
      median: percentile(delays, 0.5),
      p95: percentile(delays, 0.95),
    };
  }
  console.log(`stage: guest-to-guest video delay, ms: ${JSON.stringify(result)}`);
  await testInfo.attach("guest-to-guest delay", {
    body: JSON.stringify(result, null, 2),
    contentType: "application/json",
  });
  for (const [direction, r] of Object.entries(result)) {
    // At least 10 frames a second came through; LiveKit sends the 640x360 layer at up to 20.
    expect(r.frames, direction).toBeGreaterThan(100);
    expect(r.median, direction).toBeLessThan(300);
  }

  // The streamer joins with Chromium's fake camera; both guests see them.
  await page.getByRole("button", { name: "Join my stage" }).click();
  await expect(page.getByRole("status")).toHaveText(`on stage in ${streamer.toLowerCase()}`);
  await sees(a, `${streamer} (streamer)`);
  await sees(b, `${streamer} (streamer)`);
  await expect(page.locator("figure:not(.local)")).toHaveCount(2);

  // Revoking the link stops new guests; the ones on stage stay.
  await page.getByRole("button", { name: "Revoke invite links" }).click();
  await expect(page.getByRole("status")).toHaveText("invite links revoked");
  const late = await page.request.post(`${control.webUrl}/api/stage/join`, {
    data: { invite: new URL(invite).hash.slice("#invite=".length), name: "late" },
  });
  expect(late.status()).toBe(403);
  await expect(a.locator("figure:not(.local)")).toHaveCount(2);

  await a.getByRole("button", { name: "Leave" }).click();
  await expect(a.getByRole("status")).toHaveText("left the stage");
  await expect(b.locator("figure:not(.local)")).toHaveCount(1);
});

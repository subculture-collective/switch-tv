// The directory end to end: a streamer goes live with their key, the channel appears with its
// viewers, and it goes away when the stream stops. controld runs with a 1 s viewer heartbeat.
import type { ChildProcess } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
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
  await expect(entry).toContainText(/live 0 viewers/, { timeout: 5_000 });

  // Two players watching, then one.
  const first = await context.newPage();
  await first.goto("/directory.html");
  // The name opens the channel's page, which is live with its viewers and links to the player.
  await first.getByRole("main").getByRole("link", { name: listed.owner }).click();
  await expect(first).toHaveURL(`/channel.html?name=${listed.name.replace(/\.hang$/, "")}`);
  await expect(first.getByTestId("channel-live")).toContainText("LIVE");
  await first.getByRole("link", { name: "Watch live" }).click();
  await expect(first).toHaveURL(`/?broadcast=${listed.name}`);
  await expect(first.locator("#status")).toHaveText(/s behind live/, { timeout: 20_000 });
  await expect(entry).toContainText(/\b1 viewer\b/, { timeout: 5_000 });
  const second = await context.newPage();
  await second.goto(`/?broadcast=${listed.name}`);
  await expect(entry).toContainText(/\b2 viewers\b/, { timeout: 5_000 });
  await second.close();
  await expect(entry).toContainText(/\b1 viewer\b/, { timeout: 10_000 });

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

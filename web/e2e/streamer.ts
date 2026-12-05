// What the specs that go live with a stream key share.
import { type ChildProcess, spawn } from "node:child_process";
import { expect, type Page } from "@playwright/test";
import { signUp } from "./accounts.ts";
import { control } from "./stack.ts";

/** Makes a streamer's account and leaves the page on its account page, signed in. */
export async function signUpStreamer(page: Page, name: string): Promise<void> {
  await signUp(page, name, "streamer");
  // The page the confirmation link opened still shows the role from before.
  await page.goto(control.accountUrl);
  await expect(page.getByRole("status")).toHaveText(`signed in as ${name} (streamer)`);
}

/** Streams a test pattern and tone over SRT with ffmpeg until the process is stopped. */
export function publishSrt(url: string): ChildProcess {
  return publish("mpegts", url);
}

/** The same over RTMP. */
export function publishRtmp(url: string): ChildProcess {
  return publish("flv", url);
}

function publish(format: string, url: string): ChildProcess {
  return spawn(
    "ffmpeg",
    [
      ..."-nostdin -hide_banner -loglevel warning -re".split(" "),
      ...["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"],
      ..."-c:v libx264 -preset ultrafast -tune zerolatency -g 30 -bf 0 -c:a aac".split(" "),
      ...["-f", format, url],
    ],
    { stdio: "ignore" },
  );
}

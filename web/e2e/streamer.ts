// What the specs that go live with a stream key share.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { control } from "./stack.ts";

/** Signs up a user, confirms the address, makes them a streamer and leaves them signed in. */
export async function signUpStreamer(page: Page, name: string): Promise<void> {
  const email = `${name}@example.com`;
  const status = page.getByRole("status");
  await page.goto(control.accountUrl);
  const signUp = page.getByRole("form", { name: "Sign up" });
  await signUp.getByLabel("Email").fill(email);
  await signUp.getByLabel("Name").fill(name);
  await signUp.getByLabel("Password").fill("correct horse battery");
  await signUp.getByRole("button", { name: "Sign up" }).click();
  await expect(status).toHaveText(/check your email/);
  let link: string | undefined;
  await expect.poll(async () => (link = await verifyLink(email))).toBeTruthy();

  const setRole = spawnSync(control.bin, ["set-role", email, "streamer"], {
    env: { ...process.env, DATABASE_URL: control.databaseUrl },
    encoding: "utf8",
  });
  expect(setRole.status, setRole.stderr).toBe(0);

  await page.goto("about:blank");
  await page.goto(link as string);
  await expect(status).toHaveText(`signed in as ${name} (streamer)`);
}

async function verifyLink(address: string): Promise<string | undefined> {
  const files = (await readdir(control.mailDir).catch(() => [])).sort().reverse();
  for (const file of files) {
    const mail = JSON.parse(await readFile(path.join(control.mailDir, file), "utf8"));
    if (mail.to === address)
      return mail.text.match(/http:\/\/localhost:\d+\/account\.html#verify=[\w-]+/)?.[0];
  }
  return undefined;
}

/** Streams a test pattern and tone over SRT with ffmpeg until the process is stopped. */
export function publishSrt(url: string): ChildProcess {
  return spawn(
    "ffmpeg",
    [
      ..."-nostdin -hide_banner -loglevel warning -re".split(" "),
      ...["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"],
      ..."-c:v libx264 -preset ultrafast -tune zerolatency -g 30 -bf 0 -c:a aac".split(" "),
      ...["-f", "mpegts", url],
    ],
    { stdio: "ignore" },
  );
}

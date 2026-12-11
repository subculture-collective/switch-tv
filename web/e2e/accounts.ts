// Accounts for the browser tests, made through controld and the emails it writes to files.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { control, webUrl } from "./stack.ts";

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Returns the newest email controld wrote for the address. */
export async function lastMailTo(address: string): Promise<Mail | undefined> {
  const files = (await readdir(control.mailDir).catch(() => [])).sort().reverse();
  for (const file of files) {
    const mail: Mail = JSON.parse(await readFile(path.join(control.mailDir, file), "utf8"));
    if (mail.to === address) return mail;
  }
  return undefined;
}

/** Makes a confirmed account with this role and signs the page's browser in to it. */
/**
 * A short token for account and stream names that differs between test copies started
 * in the same millisecond, such as under `--repeat-each` with several workers.
 */
export function unique(): string {
  const random = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0");
  return `${Date.now().toString(36)}${random}`;
}

export async function signUp(page: Page, name: string, role = "viewer"): Promise<void> {
  const email = `${name}@example.com`;
  // An address of its own (TRUST_PROXY in playwright.config.ts), so that a whole run's
  // accounts do not share one client's sign-up limit.
  const byte = () => Math.floor(Math.random() * 256);
  const from = { "x-forwarded-for": `10.${byte()}.${byte()}.${byte()}` };
  await page.route("**/api/auth/verify-email", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...from } }),
  );
  const sent = await page.request.post(`${webUrl}/api/auth/sign-up`, {
    headers: from,
    data: { email, name, password: "correct horse battery", birth_date: "1990-05-05" },
  });
  expect(sent.status()).toBe(202);
  let mail: Mail | undefined;
  await expect.poll(async () => (mail = await lastMailTo(email))).toBeTruthy();
  const link = mail?.text.match(/http:\/\/localhost:\d+\/account\.html#verify=[\w-]+/)?.[0];
  expect(link, mail?.text).toBeTruthy();
  // Following the link confirms the address and signs in.
  await page.goto(link as string);
  await expect(page.getByRole("status")).toHaveText(`signed in as ${name} (viewer)`);
  if (role !== "viewer") {
    await promisify(execFile)(control.bin, ["set-role", email, role], {
      env: { ...process.env, DATABASE_URL: control.databaseUrl },
    });
  }
}

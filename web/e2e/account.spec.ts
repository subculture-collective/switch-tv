import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { control } from "./stack.ts";

interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Returns the newest email controld wrote for the address. */
async function lastMailTo(address: string): Promise<Mail | undefined> {
  const files = (await readdir(control.mailDir).catch(() => [])).sort().reverse();
  for (const file of files) {
    const mail: Mail = JSON.parse(await readFile(path.join(control.mailDir, file), "utf8"));
    if (mail.to === address) return mail;
  }
  return undefined;
}

test("sign up by email, add a passkey, and sign in with it", async ({ page }) => {
  // Chromium's virtual authenticator stands in for a platform passkey with user verification.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  const name = `e2e_${Date.now()}`;
  const email = `${name}@example.com`;
  const password = "correct horse battery";
  const status = page.getByRole("status");
  const signedIn = `signed in as ${name} (viewer)`;

  await page.goto(control.accountUrl);
  await expect(status).toHaveText("signed out");
  const signUp = page.getByRole("form", { name: "Sign up" });
  await signUp.getByLabel("Email").fill(email);
  await signUp.getByLabel("Name").fill(name);
  await signUp.getByLabel("Password").fill(password);
  await signUp.getByRole("button", { name: "Sign up" }).click();
  await expect(status).toHaveText(/check your email/);

  // Follow the emailed link.
  let mail: Mail | undefined;
  await expect.poll(async () => (mail = await lastMailTo(email))).toBeTruthy();
  const link = mail?.text.match(/http:\/\/localhost:\d+\/account\.html#verify=[\w-]+/)?.[0];
  expect(link, mail?.text).toBeTruthy();
  await page.goto("about:blank");
  await page.goto(link as string);
  await expect(status).toHaveText(signedIn);
  // The token leaves the address bar once used.
  await expect(page).toHaveURL(control.accountUrl);

  const session = (await page.context().cookies()).find((c) => c.name === "__Host-session");
  expect(session).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax", path: "/" });
  expect(session?.expires).toBeGreaterThan(Date.now() / 1000);

  await page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.locator("#passkeys li")).toHaveCount(1);
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  expect(credentials).toHaveLength(1);
  expect(credentials[0].isResidentCredential).toBe(true);

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(status).toHaveText("signed out");
  await page.reload();
  await expect(status).toHaveText("signed out");

  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(status).toHaveText(signedIn);
  const { credentials: used } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  expect(used[0].signCount).toBeGreaterThan(credentials[0].signCount);

  // The password still works.
  await page.getByRole("button", { name: "Sign out" }).click();
  const signIn = page.getByRole("form", { name: "Sign in" });
  await signIn.getByLabel("Email").fill(email);
  await signIn.getByLabel("Password").fill(password);
  await signIn.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(status).toHaveText(signedIn);
});

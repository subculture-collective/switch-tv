// Two-factor sign-in (#304). The API is answered by the tests, so no account is made (sign-ups
// are rate limited); the Go tests cover the server.
import { expect, type Page, test } from "@playwright/test";
import { control } from "./stack.ts";

const user = { email: "alice@example.com", name: "Alice_1", role: "viewer" };
// A 1x1 PNG stands in for the QR code.
const pixel =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const codes = Array.from({ length: 10 }, (_, i) => `abcd-efgh-ijkl-mno${i}`);

/** The signed-in sections other than two-factor. */
async function quietSections(page: Page) {
  await page.route("**/api/passkeys", (route) => route.fulfill({ json: { passkeys: [] } }));
  await page.route("**/api/me/sessions", (route) => route.fulfill({ json: { sessions: [] } }));
}

test("sign-in asks for a code after the password when two-factor is on", async ({ page }) => {
  let signedIn = false;
  const sent: unknown[] = [];
  await quietSections(page);
  await page.route("**/api/me", (route) =>
    signedIn
      ? route.fulfill({ json: user })
      : route.fulfill({ status: 401, json: { error: "sign in first" } }),
  );
  await page.route("**/api/me/two-factor", (route) =>
    route.fulfill({ json: { available: true, enabled: true, backup_codes_left: 9 } }),
  );
  await page.route("**/api/auth/sign-in", (route) =>
    route.fulfill({ status: 202, json: { two_factor_required: true, challenge: "chal-1" } }),
  );
  await page.route("**/api/auth/sign-in/two-factor", (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    if (body.code !== "123456") {
      return route.fulfill({ status: 401, json: { error: "wrong code" } });
    }
    signedIn = true;
    return route.fulfill({ json: user });
  });

  const status = page.getByRole("status");
  await page.goto(control.accountUrl);
  await expect(status).toHaveText("signed out");
  const signIn = page.getByRole("form", { name: "Sign in" });
  await signIn.getByLabel("Email or username").fill("alice");
  await signIn.getByLabel("Password").fill("correct horse battery");
  await signIn.getByRole("button", { name: "Sign in", exact: true }).click();

  await expect(status).toHaveText("enter your two-factor code");
  const second = page.getByRole("form", { name: "Two-factor code" });
  await second.getByLabel("Code").fill("000000");
  await second.getByRole("button", { name: "Sign in" }).click();
  await expect(second.getByRole("alert")).toHaveText("wrong code");
  await second.getByLabel("Code").fill("123456");
  await second.getByRole("button", { name: "Sign in" }).click();
  await expect(status).toHaveText("signed in as Alice_1 (viewer)");
  expect(sent).toEqual([
    { challenge: "chal-1", code: "000000" },
    { challenge: "chal-1", code: "123456" },
  ]);
  await expect(page.getByRole("region", { name: "Two-factor sign-in" })).toContainText(
    "Two-factor is on. 9 of 10 backup codes left.",
  );
});

test("a password reset on an account with two-factor still asks for a code", async ({ page }) => {
  await quietSections(page);
  await page.route("**/api/me/two-factor", (route) =>
    route.fulfill({ json: { available: true, enabled: true, backup_codes_left: 10 } }),
  );
  await page.route("**/api/auth/password-reset/confirm", (route) =>
    route.fulfill({ status: 202, json: { two_factor_required: true, challenge: "chal-2" } }),
  );
  await page.route("**/api/auth/sign-in/two-factor", (route) => route.fulfill({ json: user }));

  const status = page.getByRole("status");
  await page.goto(`${control.accountUrl}#reset=link-token`);
  await expect(status).toHaveText("choose a new password");
  const reset = page.getByRole("form", { name: "Choose a new password" });
  await reset.getByLabel("New password").fill("a new password, longer");
  await reset.getByRole("button", { name: "Set password" }).click();
  await expect(status).toHaveText("enter your two-factor code");
  await expect(page.getByRole("form", { name: "Choose a new password" })).toHaveCount(0);

  const second = page.getByRole("form", { name: "Two-factor code" });
  await second.getByLabel("Code").fill("abcd-efgh-ijkl-mnop");
  await second.getByRole("button", { name: "Sign in" }).click();
  await expect(status).toHaveText("signed in as Alice_1 (viewer)");
});

test("turn on two-factor with a QR code, see the backup codes once, and turn it off", async ({
  page,
}) => {
  let state = { available: true, enabled: false, backup_codes_left: 0 };
  const calls: string[] = [];
  await quietSections(page);
  await page.route("**/api/me", (route) => route.fulfill({ json: user }));
  await page.route("**/api/me/two-factor", (route) => route.fulfill({ json: state }));
  await page.route("**/api/me/two-factor/*", (route) => {
    const action = route.request().url().split("/").pop() ?? "";
    const body = route.request().postDataJSON();
    calls.push(`${action} ${JSON.stringify(body)}`);
    switch (action) {
      case "setup":
        return route.fulfill({
          json: {
            secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
            uri: "otpauth://totp/Zaal:Alice_1?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
            qr: pixel,
          },
        });
      case "confirm":
        state = { available: true, enabled: true, backup_codes_left: 10 };
        return route.fulfill({ json: { backup_codes: codes } });
      case "disable":
        state = { available: true, enabled: false, backup_codes_left: 0 };
        return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404, json: { error: "unexpected" } });
  });

  await page.goto(control.accountUrl);
  const section = page.getByRole("region", { name: "Two-factor sign-in" });
  await section.getByLabel("Current password").fill("correct horse battery");
  await section.getByRole("button", { name: "Set up two-factor" }).click();

  await expect(
    section.getByRole("img", { name: "QR code for your authenticator app" }),
  ).toBeVisible();
  await expect(section.locator("#two-factor-secret")).toHaveText(
    "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP",
  );
  await section.getByLabel("Code from the app").fill("123456");
  await section.getByRole("button", { name: "Turn on two-factor" }).click();

  await expect(section.locator("#backup-codes li")).toHaveCount(10);
  await expect(page.getByRole("status")).toHaveText(
    "two-factor is on; your other sessions were signed out",
  );
  // Analytics leaves the codes out of replays and never hears of a copy from them
  // (deploy/tv/README.md#analytics); a copy from the rest of the page still reaches it.
  await expect(section.locator("#backup-codes")).toHaveClass(/\brr-block\b/);
  const copyReaches = (selector: string) =>
    page.evaluate((selector) => {
      let reached = false;
      const listen = () => {
        reached = true;
      };
      document.addEventListener("copy", listen);
      document
        .querySelector(selector)
        ?.dispatchEvent(new ClipboardEvent("copy", { bubbles: true }));
      document.removeEventListener("copy", listen);
      return reached;
    }, selector);
  expect(await copyReaches("#backup-codes code")).toBe(false);
  expect(await copyReaches("#two-factor-title")).toBe(true);
  await section.getByRole("button", { name: "I saved these codes" }).click();
  // Shown once: gone after they are dismissed.
  await expect(section.locator("#backup-codes")).toHaveCount(0);
  await expect(section).toContainText("Two-factor is on. 10 of 10 backup codes left.");

  const off = section.getByRole("form", { name: "Turn off two-factor" });
  await off.getByLabel("Current password").fill("correct horse battery");
  await off.getByLabel("Code from the app or a backup code").fill("654321");
  await off.getByRole("button", { name: "Turn off two-factor" }).click();
  await expect(page.getByRole("status")).toHaveText("two-factor is off");
  await expect(section.getByRole("button", { name: "Set up two-factor" })).toBeVisible();

  expect(calls).toEqual([
    'setup {"password":"correct horse battery"}',
    'confirm {"code":"123456"}',
    'disable {"password":"correct horse battery","code":"654321"}',
  ]);
});

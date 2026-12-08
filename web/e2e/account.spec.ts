import { expect, test } from "@playwright/test";
import { lastMailTo, type Mail, unique } from "./accounts.ts";
import { control } from "./stack.ts";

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

  const name = `e2e_${unique()}`;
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

test("the watch and directory pages lead to sign-up", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in or sign up" }).click();
  await expect(page.getByRole("form", { name: "Sign up" })).toBeVisible();
  await page.getByRole("link", { name: "Live channels" }).click();
  await page.getByRole("link", { name: "Sign in or sign up" }).click();
  await expect(page.getByRole("form", { name: "Sign up" })).toBeVisible();
});

test("the top bar offers Log in and Sign up, then an avatar menu once signed in", async ({
  page,
}) => {
  // The control plane is answered by the test, so no account is made (sign-ups are rate limited).
  let signedIn = true;
  await page.route("**/api/me", (route) =>
    signedIn
      ? route.fulfill({ json: { name: "Alice_1", role: "viewer" } })
      : route.fulfill({ status: 401, json: { error: "signed out" } }),
  );
  await page.route("**/api/auth/sign-out", (route) => {
    signedIn = false;
    return route.fulfill({ status: 204 });
  });
  const bar = page.locator(".shell-bar");
  signedIn = false;
  await page.goto("/directory.html");
  await expect(bar.getByRole("link", { name: "Log in" })).toBeVisible();
  await expect(bar.getByRole("link", { name: "Sign up" })).toBeVisible();

  signedIn = true;
  await page.goto("/directory.html");
  await expect(bar.getByRole("link", { name: "Log in" })).toHaveCount(0);
  const avatar = bar.getByRole("button", { name: "Account menu" });
  await avatar.click();
  const menu = page.getByRole("menu", { name: "Account" });
  await expect(menu.getByRole("menuitem", { name: "Your channel" })).toHaveAttribute(
    "href",
    "/channel.html?name=alice_1",
  );
  await expect(menu.getByRole("menuitem", { name: "Settings" })).toHaveAttribute(
    "href",
    "/account.html",
  );

  // Escape closes it, and so does a click outside.
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await avatar.click();
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await expect(menu).toBeHidden();

  await avatar.click();
  await menu.getByRole("menuitem", { name: "Log out" }).click();
  await expect(bar.getByRole("link", { name: "Log in" })).toBeVisible();
});

test("Log in and Sign up keep the phone header to one row", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/directory.html");
  await expect(page.locator(".shell-bar").getByRole("link", { name: "Sign up" })).toBeVisible();
  expect((await page.locator(".shell-bar").boundingBox())?.height ?? 0).toBeLessThan(70);
});

test("sign-up checks the name while typing and still handles a taken name on submit", async ({
  page,
}) => {
  // The control plane is answered by the test, so no account is made (sign-ups are rate limited).
  const asked: string[] = [];
  await page.route("**/api/auth/name-available**", (route) => {
    const name = new URL(route.request().url()).searchParams.get("name") ?? "";
    asked.push(name);
    return route.fulfill({ json: { available: !name.startsWith("taken") } });
  });
  await page.route("**/api/auth/sign-up", (route) =>
    route.fulfill({ status: 409, json: { error: "that name is taken" } }),
  );
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { error: "signed out" } }),
  );

  await page.goto(control.accountUrl);
  const signUp = page.getByRole("form", { name: "Sign up" });
  const name = signUp.getByLabel("Name");
  await name.pressSequentially("taken_one", { delay: 30 });
  await expect(signUp.getByText("That name is taken.")).toBeVisible();
  // Typing is debounced: one request for the finished name, none for its prefixes.
  expect(asked).toEqual(["taken_one"]);

  await name.fill("free_one");
  await expect(signUp.getByText("That name is free.")).toBeVisible();

  // A name taken in the meantime is still refused on submit.
  await signUp.getByLabel("Email").fill("someone@example.com");
  await signUp.getByLabel("Password").fill("correct horse battery");
  await signUp.getByRole("button", { name: "Sign up" }).click();
  await expect(signUp.getByRole("alert")).toHaveText("that name is taken");
});

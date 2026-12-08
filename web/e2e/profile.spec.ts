// Account settings (#299): a signed-in viewer changes their name, password and email address.
// The new address takes effect only after its emailed link is opened.
import { expect, test } from "@playwright/test";
import { lastMailTo, type Mail, signUp, unique } from "./accounts.ts";
import { control } from "./stack.ts";

test("change the name, the password and the email address", async ({ page }) => {
  const name = `prof_${unique()}`;
  const renamed = `${name}_b`;
  const oldPassword = "correct horse battery";
  const newPassword = "a different horse battery";
  const newEmail = `${renamed}@example.org`;
  const status = page.getByRole("status");
  await signUp(page, name);

  const nameForm = page.getByRole("form", { name: "Name" });
  await nameForm.getByLabel("Name").fill(renamed);
  await nameForm.getByRole("button", { name: "Change name" }).click();
  await expect(status).toHaveText(`signed in as ${renamed} (viewer)`);

  const passwordForm = page.getByRole("form", { name: "Password" });
  await passwordForm.getByLabel("Current password").fill("wrong horse battery");
  await passwordForm.getByLabel("New password").fill(newPassword);
  await passwordForm.getByRole("button", { name: "Change password" }).click();
  await expect(passwordForm.getByRole("alert")).toHaveText("wrong current password");
  await passwordForm.getByLabel("Current password").fill(oldPassword);
  await passwordForm.getByRole("button", { name: "Change password" }).click();
  await expect(status).toHaveText(/password changed/);

  const emailForm = page.getByRole("form", { name: "Email address" });
  await emailForm.getByLabel("New email").fill(newEmail);
  await emailForm.getByLabel("Current password").fill(newPassword);
  await emailForm.getByRole("button", { name: "Send a confirmation link" }).click();
  await expect(status).toHaveText(/we sent a link/);
  await expect(emailForm.getByText(`Now ${name}@example.com.`)).toBeVisible();

  let mail: Mail | undefined;
  await expect.poll(async () => (mail = await lastMailTo(newEmail))).toBeTruthy();
  const link = mail?.text.match(/http:\/\/localhost:\d+\/account\.html#email=[\w-]+/)?.[0];
  expect(link, mail?.text).toBeTruthy();
  await page.goto("about:blank");
  await page.goto(link as string);
  await expect(status).toHaveText(`email address changed to ${newEmail}`);
  await expect(page).toHaveURL(control.accountUrl);
  await expect(
    page.getByRole("form", { name: "Email address" }).getByText(`Now ${newEmail}.`),
  ).toBeVisible();

  // The new address and password sign in.
  await page.getByRole("button", { name: "Sign out" }).click();
  const signIn = page.getByRole("form", { name: "Sign in" });
  await signIn.getByLabel("Email").fill(newEmail);
  await signIn.getByLabel("Password").fill(newPassword);
  await signIn.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(status).toHaveText(`signed in as ${renamed} (viewer)`);
});

import { expect, test } from "@playwright/test";
import { control } from "./stack.ts";

test("the account page lists sessions, marks this one and signs out the others", async ({
  page,
}) => {
  // Answered by the test, so no account is made (sign-ups are rate limited).
  let sessions = [
    {
      id: "s-here",
      device: "Firefox on Linux",
      created_at: "2026-12-01T10:00:00Z",
      last_used_at: "2026-12-08T10:00:00Z",
      current: true,
    },
    {
      id: "s-phone",
      device: "Safari on iOS",
      created_at: "2026-12-02T10:00:00Z",
      last_used_at: "2026-12-07T10:00:00Z",
      current: false,
    },
    {
      id: "s-desk",
      device: "Chrome on Windows",
      created_at: "2026-12-03T10:00:00Z",
      last_used_at: "2026-12-06T10:00:00Z",
      current: false,
    },
  ];
  const deleted: string[] = [];
  await page.route("**/api/me", (route) =>
    route.fulfill({ json: { name: "Alice_1", role: "viewer" } }),
  );
  await page.route("**/api/passkeys", (route) => route.fulfill({ json: { passkeys: [] } }));
  await page.route("**/api/me/sessions", (route) => {
    if (route.request().method() === "DELETE") {
      deleted.push("others");
      sessions = sessions.filter((s) => s.current);
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { sessions } });
  });
  await page.route("**/api/me/sessions/*", (route) => {
    const id = route.request().url().split("/").pop() ?? "";
    deleted.push(id);
    sessions = sessions.filter((s) => s.id !== id);
    return route.fulfill({ status: 204 });
  });

  await page.goto(control.accountUrl);
  const list = page.locator("#sessions li");
  await expect(list).toHaveCount(3);
  const here = list.filter({ hasText: "Firefox on Linux" });
  await expect(here).toContainText("this device");
  // The current session cannot be ended from the list.
  await expect(here.getByRole("button")).toHaveCount(0);

  await list.filter({ hasText: "Safari on iOS" }).getByRole("button", { name: "Sign out" }).click();
  await expect(list).toHaveCount(2);
  expect(deleted).toEqual(["s-phone"]);

  await page.getByRole("button", { name: "Sign out other sessions" }).click();
  await expect(list).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Sign out other sessions" })).toHaveCount(0);
  expect(deleted).toEqual(["s-phone", "others"]);
});

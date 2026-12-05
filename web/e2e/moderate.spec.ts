import { type Browser, expect, type Page, test } from "@playwright/test";
import { Centrifuge } from "centrifuge";
import { signUp, unique } from "./accounts.ts";
import { chat, control } from "./stack.ts";

/** Opens a page signed in to a new account with this role. */
async function account(browser: Browser, name: string, role?: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signUp(page, name, role);
  return page;
}

/** Joins a stream's chat on the chat page. */
async function join(page: Page, broadcast: string, name: string): Promise<void> {
  await page.goto(`${control.webUrl}/chat.html?broadcast=${broadcast}`);
  await expect(page.getByRole("status")).toHaveText(`joined chat:${broadcast} as ${name}`);
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("Message").fill(text);
  await page.getByLabel("Message").press("Enter");
}

/** Makes a chat call as the account signed in on the page, and returns the error code if refused. */
async function callAs(page: Page, method: string, data: object): Promise<number | undefined> {
  const { token } = await page.evaluate(async () => (await fetch("/api/chat/token")).json());
  const client = new Centrifuge(chat.gatewayUrl, { token });
  client.connect();
  try {
    await client.rpc(method, data);
    return undefined;
  } catch (error) {
    return (error as { code: number }).code;
  } finally {
    client.disconnect();
  }
}

test("moderators act from the console, and admins read the audit log", async ({ browser }) => {
  const run = unique();
  const broadcast = `mod-${run}.hang`;
  const channel = `chat:${broadcast}`;
  const [aliceName, bobName, modName, bossName] = ["alice", "bob", "mod", "boss"].map(
    (who) => `${who}_${run}`,
  );
  const alice = await account(browser, aliceName);
  const bob = await account(browser, bobName);
  await join(alice, broadcast, aliceName);
  await join(bob, broadcast, bobName);
  await send(alice, "hello");
  await send(bob, "bob here");
  await send(alice, "buy my stuff");
  await expect(bob.getByRole("listitem")).toHaveCount(3);

  // Viewers cannot open the console or call its methods.
  await alice.goto(`${control.webUrl}/moderate.html?broadcast=${broadcast}`);
  await expect(alice.getByRole("status")).toHaveText("moderators only");
  await expect(alice.getByRole("list", { name: "Messages", exact: true })).toBeHidden();
  const guest = await (await browser.newContext()).newPage();
  await guest.goto(`${control.webUrl}/moderate.html`);
  await expect(guest.getByRole("status")).toHaveText(
    "moderators only: sign in on the account page",
  );
  const userId = await alice.evaluate(async () => (await (await fetch("/api/me")).json()).id);
  expect(await callAs(alice, "chat:user", { channel, user_id: userId })).toBe(403);
  expect(await callAs(alice, "chat:audit", { channel })).toBe(403);
  await join(alice, broadcast, aliceName);

  const mod = await account(browser, modName, "moderator");
  expect(await callAs(mod, "chat:audit", { channel })).toBe(403);
  await mod.goto(`${control.webUrl}/moderate.html?broadcast=${broadcast}`);
  await expect(mod.getByRole("status")).toHaveText(`moderating ${channel} as ${modName}`);
  await expect(mod.locator("#audit")).toBeHidden();
  const messages = mod.getByRole("list", { name: "Messages", exact: true }).getByRole("listitem");
  await expect(messages).toHaveText([
    new RegExp(`${aliceName}: hello`),
    new RegExp(`${bobName}: bob here`),
    new RegExp(`${aliceName}: buy my stuff`),
  ]);

  // Alice's history: her messages, and then each action against her.
  await messages.first().getByRole("button", { name: aliceName }).click();
  await expect(mod.getByRole("heading", { name: aliceName })).toBeVisible();
  const theirs = mod.getByRole("list", { name: "Their messages" }).getByRole("listitem");
  const actions = mod.getByRole("list", { name: "Actions against them" }).getByRole("listitem");
  await expect(theirs).toHaveText([
    new RegExp(`${channel}: buy my stuff`),
    new RegExp(`${channel}: hello`),
  ]);
  await expect(actions).toHaveCount(0);

  await messages
    .filter({ hasText: "buy my stuff" })
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(messages).toHaveCount(2);
  for (const page of [alice, bob]) await expect(page.getByRole("listitem")).toHaveCount(2);
  await expect(theirs).toHaveText([new RegExp(`${channel}: hello`)]);
  await expect(actions).toHaveText([
    new RegExp(`${modName} deleted a message from ${aliceName} in ${channel}$`),
  ]);

  await mod.getByLabel("Time-out length").selectOption("1 minute");
  await mod.getByRole("button", { name: "Time out" }).click();
  await expect(actions.first()).toHaveText(new RegExp(`${modName} timed out ${aliceName} until`));
  await send(alice, "am I quiet?");
  await expect(alice.getByRole("status")).toHaveText(/^not sent: you are timed out for another/);

  await mod.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(actions.first()).toHaveText(new RegExp(`${modName} banned ${aliceName} in`));
  await send(alice, "still there?");
  await expect(alice.getByRole("status")).toHaveText("not sent: you are banned from this channel");

  await mod.getByRole("button", { name: "Unban" }).click();
  await expect(actions.first()).toHaveText(new RegExp(`${modName} unbanned ${aliceName} in`));
  await send(alice, "back");
  await expect(bob.getByRole("listitem").last()).toHaveText(new RegExp(`${aliceName}: back$`));
  await expect(actions).toHaveCount(4);

  await mod.getByLabel("Slow mode, seconds").fill("30");
  await mod.getByRole("button", { name: "Set slow mode" }).click();
  await expect(mod.getByRole("status")).toHaveText("done: slow");
  await send(bob, "one");
  await expect(alice.getByRole("listitem").last()).toHaveText(new RegExp(`${bobName}: one$`));
  await send(bob, "two");
  await expect(bob.getByRole("status")).toHaveText(/^not sent: slow mode: one message every 30s/);
  await mod.getByLabel("Slow mode, seconds").fill("0");
  await mod.getByRole("button", { name: "Set slow mode" }).click();
  await expect(mod.getByRole("status")).toHaveText("done: slow");

  // The admin's console has the audit log, newest first. Other tests' actions may be in it too.
  const boss = await account(browser, bossName, "admin");
  await boss.goto(`${control.webUrl}/moderate.html?broadcast=${broadcast}`);
  const log = boss.getByRole("list", { name: "Audit log" }).getByRole("listitem");
  const ours = log.filter({ hasText: ` in ${channel}` });
  await expect(ours).toHaveText([
    new RegExp(`${modName} turned slow mode off in`),
    new RegExp(`${modName} set slow mode to 30 s in`),
    new RegExp(`${modName} unbanned ${aliceName} in`),
    new RegExp(`${modName} banned ${aliceName} in`),
    new RegExp(`${modName} timed out ${aliceName} until`),
    new RegExp(`${modName} deleted a message from ${aliceName} in`),
  ]);

  for (const page of [alice, bob, guest, mod, boss]) await page.context().close();
});

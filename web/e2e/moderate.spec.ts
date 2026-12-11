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
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByLabel("Message", { exact: true }).press("Enter");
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
  // The deleted message stays on their screens as a placeholder.
  for (const page of [alice, bob]) await expect(page.getByRole("listitem")).toHaveCount(3);
  await expect(theirs).toHaveText([new RegExp(`${channel}: hello`)]);
  await expect(actions).toHaveText([
    new RegExp(`${modName} deleted a message from ${aliceName} in ${channel}$`),
  ]);

  await mod.getByLabel("Time-out length").selectOption("1 minute");
  await mod.getByRole("button", { name: "Time out" }).click();
  await expect(actions.first()).toHaveText(new RegExp(`${modName} timed out ${aliceName} until`));
  // The send box stops the viewer at once and says why.
  await expect(alice.locator("#blocked")).toHaveText(/^You are timed out for another/);
  await expect(alice.getByRole("button", { name: "Send" })).toBeDisabled();

  await mod.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(actions.first()).toHaveText(new RegExp(`${modName} banned ${aliceName} in`));
  await expect(alice.locator("#blocked")).toHaveText("You are banned from this channel.");
  await expect(alice.getByLabel("Message", { exact: true })).toBeDisabled();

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
  await expect(bob.locator("#blocked")).toHaveText(/^Slow mode: you can send again in \d+s\.$/);
  await expect(bob.getByRole("button", { name: "Send" })).toBeDisabled();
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

test("held messages wait for a moderator, and only their sender sees them", async ({ browser }) => {
  const run = unique();
  const broadcast = `held-${run}.hang`;
  const channel = `chat:${broadcast}`;
  const [aliceName, bobName, modName] = ["alice", "bob", "mod"].map((who) => `${who}_${run}`);
  const alice = await account(browser, aliceName);
  const bob = await account(browser, bobName);
  const mod = await account(browser, modName, "moderator");

  await mod.goto(`${control.webUrl}/moderate.html?broadcast=${broadcast}`);
  await expect(mod.getByRole("status")).toHaveText(`moderating ${channel} as ${modName}`);
  const holdLinks = mod.getByLabel("Hold messages with links for review");
  await expect(holdLinks).not.toBeChecked();
  await holdLinks.check();
  await expect(mod.getByRole("status")).toHaveText("done: links");

  await join(alice, broadcast, aliceName);
  await join(bob, broadcast, bobName);
  await send(alice, "first");
  await send(alice, "deal at example.com/x");
  await send(bob, "after");
  const theirs = bob.getByRole("listitem");
  const own = alice.getByRole("listitem");
  await expect(theirs).toHaveText([new RegExp(`${aliceName}: first$`), /: after$/]);
  await expect(own).toHaveText([
    /: first$/,
    /: deal at example.com\/x \(waiting for review\)$/,
    /: after$/,
  ]);
  // It is still pending for its sender after a reload.
  await join(alice, broadcast, aliceName);
  await expect(own).toHaveText([/: first$/, /\(waiting for review\)$/, /: after$/]);

  // Approved, it takes its place by the time it was sent.
  const queue = mod.getByRole("list", { name: "Held for review" }).getByRole("listitem");
  await expect(queue).toHaveText([new RegExp(`${aliceName}: deal at example.com/x \\(link\\)`)]);
  await queue.getByRole("button", { name: "Approve" }).click();
  await expect(queue).toHaveCount(0);
  for (const page of [alice, bob]) {
    await expect(page.getByRole("listitem")).toHaveText([
      /: first$/,
      new RegExp(`${aliceName}: deal at example.com/x$`),
      /: after$/,
    ]);
  }

  // Rejected, it leaves its sender's screen and reaches no one else.
  await send(alice, "and bad.example.net too");
  await expect(own.last()).toHaveText(/: and bad.example.net too \(waiting for review\)$/);
  await expect(queue).toHaveText([/: and bad.example.net too \(link\)/]);
  await queue.getByRole("button", { name: "Reject" }).click();
  await expect(queue).toHaveCount(0);
  await expect(own).toHaveCount(3);
  await send(bob, "still here");
  for (const page of [alice, bob]) {
    await expect(page.getByRole("listitem")).toHaveText([
      /: first$/,
      /: deal at example.com\/x$/,
      /: after$/,
      /: still here$/,
    ]);
  }

  // Both decisions are among the actions against alice.
  const messages = mod.getByRole("list", { name: "Messages", exact: true }).getByRole("listitem");
  await messages.first().getByRole("button", { name: aliceName }).click();
  await expect(
    mod.getByRole("list", { name: "Actions against them" }).getByRole("listitem"),
  ).toHaveText([
    new RegExp(`${modName} rejected a message from ${aliceName} in ${channel}$`),
    new RegExp(`${modName} approved a message from ${aliceName} in ${channel}$`),
  ]);

  for (const page of [alice, bob, mod]) await page.context().close();
});

test("moderators approve and reject held messages from the chat column", async ({ browser }) => {
  const run = unique();
  const broadcast = `held-${run}.hang`;
  const channel = `chat:${broadcast}`;
  const [aliceName, modName, otherName] = ["alice", "mod", "other"].map((who) => `${who}_${run}`);
  const alice = await account(browser, aliceName);
  const mod = await account(browser, modName, "moderator");
  const other = await account(browser, otherName, "moderator");
  for (const [page, name] of [
    [alice, aliceName],
    [mod, modName],
    [other, otherName],
  ] as const) {
    await join(page, broadcast, name);
  }
  // Viewers have no queue.
  await expect(alice.locator(".chat-held")).toHaveCount(0);
  const count = (page: Page) => page.locator(".chat-held-count");
  await expect(count(mod)).toHaveText("0");

  expect(await callAs(mod, "chat:links", { channel, hold: true })).toBeUndefined();
  await send(alice, "see https://a.example/one");
  await send(alice, "see https://a.example/two");
  await expect(count(mod)).toHaveText("2");
  await expect(count(other)).toHaveText("2");

  await mod.locator(".chat-held summary").click();
  const queue = mod.getByRole("list", { name: "Held for review" });
  await queue
    .getByRole("listitem")
    .filter({ hasText: "/one" })
    .getByRole("button", { name: "Approve" })
    .click();
  // The other moderator hears of it from the channel.
  await expect(count(other)).toHaveText("1");
  await queue
    .getByRole("listitem")
    .filter({ hasText: "/two" })
    .getByRole("button", { name: "Reject" })
    .click();
  await expect(count(mod)).toHaveText("0");
  await expect(count(other)).toHaveText("0");

  // The approved message is in everyone's chat; the rejected one left the sender's.
  for (const page of [alice, mod, other]) {
    await expect(page.locator("#log li")).toHaveText([/: see https:\/\/a\.example\/one$/]);
  }
  for (const page of [alice, mod, other]) await page.context().close();
});

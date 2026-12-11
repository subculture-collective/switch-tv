// A long and busy chat log, fed by a stand-in for the gateway, which can send what the real one
// would not: 5,000 lines of history and 50 messages a second from the first moment. Only rows in
// view are mounted, scrolling up pauses the log, and the page keeps up. chat/virtual.test.ts
// covers the arithmetic.
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { chat } from "./stack.ts";

const CHANNEL = "chat:busy.hang";
/** Messages a second, as `make load-chat` sends. */
const RATE = 50;
const BATCH_MS = 100;
const FEED_MS = 30_000;

function message(n: number) {
  // Every few lines one that wraps, so rows differ in height.
  const more = n % 7 === 0 ? " and a much longer thought that has to wrap".repeat(4) : "";
  return {
    id: `m${n}`,
    user: `viewer${n % 40}`,
    text: `message ${n}${more}`,
    color: "teal",
    badges: [],
    received_at_ms: 1_796_000_000_000 + n,
    // The newest line of history answers one far above it.
    reply: n === 4999 ? { id: "m100", user: "viewer20", text: "message 100" } : undefined,
  };
}

/** Answers the page's chat client as the gateway does, and gives a way to publish to it. */
async function gateway(page: Page, history: number) {
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket(chat.gatewayUrl, (ws) => {
    socket = ws;
    ws.onMessage((frame) => {
      for (const line of String(frame).split("\n")) {
        const { id, connect, subscribe, rpc } = JSON.parse(line);
        if (connect) ws.send(JSON.stringify({ id, connect: { client: "e2e" } }));
        if (subscribe) ws.send(JSON.stringify({ id, subscribe: {} }));
        if (rpc?.method === "chat:history") {
          const messages = Array.from({ length: history }, (_, n) => message(n));
          const room = { slow_seconds: 0, hold_links: false, timeout_ms: 0, slow_wait_ms: 0 };
          const data = { messages, deleted: [], pending: [], room };
          ws.send(JSON.stringify({ id, rpc: { data } }));
        }
      }
    });
  });
  return (data: object) =>
    socket?.send(JSON.stringify({ push: { channel: CHANNEL, pub: { data } } }));
}

/** How far the log is scrolled from its end, in pixels. */
const fromEnd = (page: Page) =>
  page.locator("#log").evaluate((log) => log.scrollHeight - log.scrollTop - log.clientHeight);

/** The first row wholly in view, and how far below the top of the log it is. */
const firstRow = (page: Page) =>
  page.locator("#log").evaluate((log) => {
    const top = log.getBoundingClientRect().top;
    const row = [...log.querySelectorAll("li")].find((li) => li.getBoundingClientRect().top >= top);
    if (!row?.dataset.id) throw new Error("no row in view");
    return { id: row.dataset.id, y: row.getBoundingClientRect().top - top };
  });

/** How far a row is now from where it was. */
const moved = async (page: Page, row: { id: string; y: number }) =>
  Math.abs(
    (await page.locator(`#log li[data-id="${row.id}"]`).evaluate((li) => {
      const log = li.parentElement as HTMLElement;
      return li.getBoundingClientRect().top - log.getBoundingClientRect().top;
    })) - row.y,
  );

test("a busy log mounts only the rows in view, and pauses when scrolled up", async ({ page }) => {
  test.setTimeout(FEED_MS + 60_000);
  const publish = await gateway(page, 5000);
  await page.goto("/chat.html?broadcast=busy.hang");
  await expect(page.getByRole("status")).toHaveText(`reading ${CHANNEL}; sign in to send`);

  const log = page.locator("#log");
  const rows = log.locator("li");
  const jump = page.locator(".chat-jump");
  await expect(rows.last()).toContainText("message 4999");
  expect(await rows.count()).toBeLessThan(300);
  await expect.poll(() => fromEnd(page)).toBeLessThan(4);
  await expect(log).toHaveAttribute("aria-live", "polite");
  await expect(jump).toHaveCount(0);

  // A click on the quote brings the message it answers into view, flashes it and pauses the log.
  await log.locator(".chat-quote").click();
  const quoted = log.locator('li[data-id="m100"]');
  await expect(quoted).toBeInViewport({ ratio: 1 });
  expect(await quoted.evaluate((row) => row.getAnimations().length)).toBe(1);
  await expect(jump).toHaveText("Back to the end");
  await jump.click();
  await expect(jump).toHaveCount(0);
  await expect.poll(() => fromEnd(page)).toBeLessThan(4);

  // The main thread's busy time, and the frames drawn in it.
  const session = await page.context().newCDPSession(page);
  await session.send("Performance.enable");
  const busy = async () => {
    const { metrics } = await session.send("Performance.getMetrics");
    return (metrics.find((metric) => metric.name === "TaskDuration")?.value ?? 0) * 1000;
  };
  await page.evaluate(() => {
    const count = () => {
      document.body.dataset.frames = `${Number(document.body.dataset.frames ?? 0) + 1}`;
      requestAnimationFrame(count);
    };
    requestAnimationFrame(count);
  });
  const frames = async () => Number(await page.locator("body").getAttribute("data-frames"));
  const busyBefore = await busy();
  const framesBefore = await frames();

  let sent = 5000;
  const feed = setInterval(() => {
    const messages = Array.from({ length: (RATE * BATCH_MS) / 1000 }, () => message(sent++));
    publish({ type: "batch", messages, dropped: 0 });
  }, BATCH_MS);
  const started = Date.now();
  try {
    // Following: the end stays in view.
    while (Date.now() - started < FEED_MS / 3) {
      await page.waitForTimeout(1000);
      expect(await fromEnd(page)).toBeLessThan(4);
      expect(await rows.count()).toBeLessThan(300);
    }

    await log.hover();
    await page.mouse.wheel(0, -3000);
    await expect(jump).toHaveText(/^\d+ new messages$/);
    await expect(log).toHaveAttribute("aria-live", "off");
    await page.waitForTimeout(500);
    const held = await firstRow(page);
    const counted = Number.parseInt((await jump.textContent()) ?? "", 10);
    await page.waitForTimeout(2000);
    expect(await moved(page, held)).toBeLessThanOrEqual(1);
    expect(Number.parseInt((await jump.textContent()) ?? "", 10)).toBeGreaterThan(counted + RATE);

    // A moderator deletes lines above the view, mounted and not, and the held row itself.
    // Each stays as a placeholder, and the held row stays where it is.
    const number = Number(held.id.slice(1));
    for (const gone of [number - 1, number - 2, number - 500]) {
      publish({ type: "delete", id: `m${gone}` });
    }
    await expect(page.locator(`#log li[data-id="m${number - 1}"]`)).toHaveClass(/deleted/);
    await expect(page.locator(`#log li[data-id="m${number - 1}"]`)).toContainText(
      "message deleted",
    );
    expect(await moved(page, held)).toBeLessThanOrEqual(1);
    publish({ type: "delete", id: held.id });
    await expect(page.locator(`#log li[data-id="${held.id}"]`)).toHaveClass(/deleted/);
    expect(await moved(page, held)).toBeLessThanOrEqual(1);
    expect(await rows.count()).toBeLessThan(300);

    await jump.click();
    await expect(jump).toHaveCount(0);
    await expect.poll(() => fromEnd(page)).toBeLessThan(4);
    await expect(log).toHaveAttribute("aria-live", "polite");

    await page.waitForTimeout(Math.max(0, FEED_MS - (Date.now() - started)));
  } finally {
    clearInterval(feed);
  }

  const perFrame = ((await busy()) - busyBefore) / ((await frames()) - framesBefore);
  await expect(rows.last()).toContainText(`message ${sent - 1}`);
  const mounted = await rows.count();
  console.log(
    `chat log: ${sent} lines, ${mounted} rows mounted, ${perFrame.toFixed(1)} ms busy a frame`,
  );
  expect(mounted).toBeLessThan(300);
  // Two frames at 60 Hz. Locally this takes 3 to 4 ms; on GitHub's shared runners, with other
  // tests running beside it, 4 to 17 ms, so one frame's worth failed on runner noise alone.
  expect(perFrame).toBeLessThan(33);

  // In the narrowest panel rows wrap again, and the paused view stays put.
  await log.hover();
  await page.mouse.wheel(0, -3000);
  await expect(jump).toBeVisible();
  await page.waitForTimeout(500);
  const held = await firstRow(page);
  const width = page.viewportSize()?.width ?? 0;
  await page.setViewportSize({ width: 292, height: 600 });
  await page.waitForTimeout(300);
  expect(await moved(page, held)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width, height: 720 });
  await page.waitForTimeout(300);
  expect(await moved(page, held)).toBeLessThanOrEqual(1);

  // A row above the view grows, as when an image in it loads late.
  const grow = (row: string) =>
    page.locator(row).evaluate((li) => {
      li.style.paddingTop = "60px";
    });
  await grow(`#log li[data-id="m${Number(held.id.slice(1)) - 1}"]`);
  await page.waitForTimeout(300);
  expect(await moved(page, held)).toBeLessThanOrEqual(1);

  // Scrolling down to the end follows again.
  for (let i = 0; i < 10 && (await jump.count()) > 0; i++) {
    await log.hover();
    await page.mouse.wheel(0, 100_000);
    await page.waitForTimeout(200);
  }
  await expect(jump).toHaveCount(0);
  // Following, a row that grows leaves the end in view.
  await grow("#log li:last-child");
  await expect.poll(() => fromEnd(page)).toBeLessThan(4);

  // A panel hidden and shown again, as when the watch page folds chat away, still follows.
  const panel = page.locator(".chat-panel");
  await panel.evaluate((element) => {
    element.style.display = "none";
  });
  publish({ type: "batch", messages: [message(sent)], dropped: 0 });
  await page.waitForTimeout(300);
  await panel.evaluate((element) => {
    element.style.display = "";
  });
  await expect(rows.last()).toContainText(`message ${sent}`);
  await expect.poll(() => fromEnd(page)).toBeLessThan(4);
});

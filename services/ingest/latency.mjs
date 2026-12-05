// What each ingest protocol adds, measured on one running stack: publishes a
// 720p30 stream with the wall clock burned in (web/e2e/publish-barcode.ts) to
// each ingest URL in turn, plays it with the web player over MoQ in headless
// Chromium, and for painted frames reads back
//
//  - glass to glass: the time the frame was painted - the time burned into it;
//  - clock error: the player's wall clock for the frame - the burned time.
//
// The URLs take turns for `rounds` rounds, since both figures differ from one
// session to the next.
//
// Usage: node latency.mjs <web-url> <relay-url> <broadcast> <rounds> <publish-url>...
// Needs `make dev` and `make ingest` running (the stream the URLs feed), and
// `npm ci` and Playwright's Chromium in web/.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { barcodeArgs } from "../../web/e2e/publish-barcode.ts";

const [webUrl, relayUrl, broadcast, rounds, ...urls] = process.argv.slice(2);
if (!urls.length) {
  console.error(
    "usage: node latency.mjs <web-url> <relay-url> <broadcast> <rounds> <publish-url>...",
  );
  process.exit(2);
}
const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))(
  "@playwright/test",
);

const browser = await chromium.launch();
try {
  for (let round = 1; round <= Number(rounds); round++) {
    for (const url of urls) await measure(round, url);
  }
} finally {
  await browser.close();
}

async function measure(round, url) {
  const publisher = spawn("ffmpeg", barcodeArgs(url), { stdio: "ignore" });
  const exited = once(publisher, "exit");
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  try {
    await page.goto(`${webUrl}/e2e/blank.html`);
    await page.evaluate(
      async ({ relayUrl, broadcast }) => {
        const { createPlayer } = await import("/player/index.ts");
        const container = document.getElementById("probe");
        window.probe = createPlayer(container, { relayUrl, broadcast, muted: true });
      },
      { relayUrl, broadcast },
    );
    await page.waitForFunction(
      () => document.querySelector("#probe canvas")?.width === 1280,
      undefined,
      { timeout: 30_000 },
    );
    // Let the player reach the latency it holds.
    await page.waitForTimeout(10_000);
    const { glass, clock } = await page.evaluate(sample, 20_000);
    const spread = (values) => {
      const sorted = values.toSorted((a, b) => a - b);
      const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
      return `min ${at(0)}, median ${at(0.5)}, p95 ${at(0.95)}, max ${at(1)} ms`;
    };
    console.log(
      `round ${round}, ${url.split(":")[0]}: ${glass.length} frames; glass to glass ${spread(glass)}; clock error ${spread(clock)}`,
    );
  } finally {
    await page.close();
    publisher.kill("SIGINT");
    await exited;
    // Lets the relay retract the broadcast before the next publisher.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
}

/** Runs in the page: both figures for each frame painted in `ms` milliseconds. */
async function sample(ms) {
  const { burnedClock, sinceBurned } = await import("/e2e/burned.ts");
  const burned = burnedClock(document.querySelector("#probe canvas"));
  // A message posted from an animation frame runs after the player has painted in it.
  const painted = () =>
    new Promise((resolve) =>
      requestAnimationFrame(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      }),
    );
  const glass = [];
  const clock = [];
  let last;
  const until = performance.now() + ms;
  while (performance.now() < until) {
    await painted();
    const now = Math.round(performance.timeOrigin + performance.now());
    const frame = burned();
    const derived = window.probe.wallClock?.getTime();
    if (frame === undefined || derived === undefined || frame === last) continue;
    last = frame;
    glass.push(sinceBurned(now, frame));
    clock.push(sinceBurned(derived, frame));
  }
  return { glass, clock };
}

// Latency added by the transcoder, measured two ways against a running stack
// whose source has the wall clock burned in (scripts/publish-test-pattern.sh):
//
//  1. Arrival: moq CLI subscribers to the source and to every rung. For each
//     frame (same media timestamp), how long after the source copy the rung
//     copy arrived.
//  2. Glass to glass (spike S1's method): the web app plays the source and every
//     rendition of the ladder side by side, muted, above the browser's wall
//     clock. Latency of a tile = clock under the tiles - clock burned into it,
//     read from the screenshots. It also reports how evenly the player received
//     each tile's bytes.
//
// Usage: node latency.mjs <web-url> <relay-url> <broadcast> <out-dir> [samples]
// Needs: scripts/install-moq.sh, and `npm ci` and Playwright's Chromium in web/.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { catalog, subscribe } from "./subscribe.mjs";

const [webUrl, relayUrl, source, outDir, samples = "6"] = process.argv.slice(2);
if (!outDir) {
  console.error("usage: node latency.mjs <web-url> <relay-url> <broadcast> <out-dir> [samples]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))(
  "@playwright/test",
);

const ladder = `${source}/transcode.hang`;
const renditions = Object.entries((await catalog(relayUrl, ladder)).video.renditions)
  .map(([track, config]) => ({
    track,
    width: config.codedWidth,
    height: config.codedHeight,
    // The ladder's catalog refers to the source's own renditions by a relative broadcast.
    broadcast: config.broadcast === undefined ? ladder : source,
  }))
  .sort((a, b) => b.height - a.height || a.broadcast.length - b.broadcast.length);
const original = renditions.find((r) => r.broadcast === source);
const rungs = renditions.filter((r) => r.broadcast === ladder);

const quantile = (values, q) =>
  values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];
const spread = (values) =>
  `median ${quantile(values, 0.5).toFixed(0)} ms, p95 ${quantile(values, 0.95).toFixed(0)} ms, max ${quantile(values, 1).toFixed(0)} ms`;

console.log("arrival after the source frame, 20 s:");
const received = await Promise.all(
  [original, ...rungs].map(
    async (r) => (await subscribe(relayUrl, r.broadcast, r.track, 20_000)).frames,
  ),
);
const sentAt = new Map(received[0].map((frame) => [frame.pts, frame.at]));
// Every subscriber starts from the cached group, so skip the first seconds.
const settled = Math.max(...received.map((frames) => frames[0].at)) + 3_000;
for (const [i, rung] of rungs.entries()) {
  const added = received[i + 1]
    .filter((frame) => frame.at > settled && sentAt.has(frame.pts))
    .map((frame) => frame.at - sentAt.get(frame.pts));
  const gaps = received[i + 1]
    .filter((frame) => frame.at > settled)
    .map((frame, n, all) => (n ? frame.at - all[n - 1].at : 0))
    .slice(1);
  console.log(`  ${rung.track}: ${added.length} frames, ${spread(added)}; gaps ${spread(gaps)}`);
}

const tiles = [{ label: "source", broadcast: source, ...original, name: source }].concat(
  renditions.map((r) => ({ ...r, label: r.track, name: ladder })),
);
const browser = await chromium.launch();
// Two 640x360 tiles a row, and room for the clock under them.
const page = await browser.newPage({
  viewport: { width: 1280, height: Math.ceil(tiles.length / 2) * 360 + 80 },
});
page.on("console", (m) => m.type() === "error" && console.error(`[page] ${m.text()}`));
// An empty page of the web app, and the engine's own element, whose rendition can
// be chosen by name. switch-tv's player picks one itself.
await page.goto(`${webUrl}/e2e/blank.html`);
const loadElement = () => page.evaluate(() => import("/@id/@moq/watch/element").then(() => true));
// Vite reloads the page when it first has to bundle this import.
await loadElement().catch(async () => {
  await page.waitForTimeout(3_000);
  await loadElement();
});
await page.evaluate(
  ({ tiles, relayUrl }) => {
    document.body.replaceChildren();
    document.body.style.cssText = "margin:0;display:grid;grid-template-columns:640px 640px";
    for (const tile of tiles) {
      const player = document.createElement("moq-watch");
      player.style.cssText = "display:block;width:640px;height:360px;overflow:hidden";
      const canvas = document.createElement("canvas");
      canvas.style.cssText = "width:100%;height:100%";
      player.append(canvas);
      player.setAttribute("muted", "");
      player.controls.target.update((target) => ({ ...target, name: tile.track }));
      player.setAttribute("url", relayUrl);
      player.setAttribute("name", tile.name);
      document.body.append(player);
    }
    const clock = document.createElement("div");
    clock.style.cssText = "grid-column:1/-1;font:700 48px monospace;color:#0f0;padding:8px";
    document.body.append(clock);
    const tick = () => {
      clock.textContent = (Date.now() / 1000).toFixed(3);
      requestAnimationFrame(tick);
    };
    tick();
  },
  { tiles, relayUrl },
);
for (const [i, tile] of tiles.entries()) {
  await page.waitForFunction(
    ({ i, tile }) => {
      const player = document.querySelectorAll("moq-watch")[i];
      return (
        player.video.source.out.track.peek() === tile.track &&
        player.querySelector("canvas").width === tile.width
      );
    },
    { i, tile },
    { timeout: 30_000 },
  );
}
console.log(`tiles, left to right then down: ${tiles.map((t) => t.label).join(", ")}`);

// Let the jitter buffers settle, then sample.
await page.waitForTimeout(5_000);
for (let i = 0; i < Number(samples); i++) {
  const file = `${outDir}/latency-${i}.png`;
  await page.screenshot({ path: file });
  console.log(file);
  await page.waitForTimeout(2_000);
}

// Bytes and frames each player took in, over 200 ms windows for 10 s.
const windows = await page.evaluate(async () => {
  const players = [...document.querySelectorAll("moq-watch")];
  const read = () => players.map((p) => ({ ...p.video.out.stats.peek(), at: performance.now() }));
  const all = [read()];
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    all.push(read());
  }
  return all;
});
console.log("player intake over 200 ms windows, 10 s:");
for (const [i, tile] of tiles.entries()) {
  const steps = windows
    .slice(1)
    .map((now, n) => now[i].bytesReceived - windows[n][i].bytesReceived);
  const first = windows[0][i];
  const last = windows.at(-1)[i];
  const seconds = (last.at - first.at) / 1000;
  console.log(
    `  ${tile.label}: ${((last.frameCount - first.frameCount) / seconds).toFixed(1)} frames/s, ` +
      `${(((last.bytesReceived - first.bytesReceived) * 8) / seconds / 1e6).toFixed(2)} Mbit/s, ` +
      `${steps.filter((bytes) => bytes === 0).length} empty windows of ${steps.length}`,
  );
}
await browser.close();

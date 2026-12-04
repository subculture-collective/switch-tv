// Spike S1 measurement: open the moq-dev watch demo in headless Chromium,
// overlay the browser's wall clock on the page, and take screenshots.
// Latency = page clock - the publisher clock burned into the video frame,
// read from each screenshot. Publisher and browser run on the same host,
// so both read the same clock.
//
// Usage: node measure.mjs <watch-page-url> <out-dir> [samples] [browser]
//   browser: chromium (default), firefox or webkit
// Playwright is resolved from the moq-dev checkout's node_modules.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const require = createRequire("/home/shared/Work/Switch/moq/package.json");
const playwright = require("playwright");

const [url, outDir, samplesArg = "5", browserName = "chromium"] = process.argv.slice(2);
if (!url || !outDir) {
	console.error("usage: node measure.mjs <watch-page-url> <out-dir> [samples] [browser]");
	process.exit(2);
}
mkdirSync(outDir, { recursive: true });

const browser = await playwright[browserName].launch({
	// Chromium needs a real GPU-less WebCodecs path; these flags are harmless elsewhere.
	args: browserName === "chromium" ? ["--autoplay-policy=no-user-gesture-required"] : [],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on("console", (m) => {
	if (m.type() === "error") console.error(`[page] ${m.text()}`);
});

const t0 = Date.now();
await page.goto(url);

// Wall-clock overlay, redrawn every animation frame.
await page.evaluate(() => {
	const el = document.createElement("div");
	el.style.cssText =
		"position:fixed;left:240px;top:620px;z-index:99999;font:700 48px monospace;color:#0f0;background:#000;padding:8px";
	document.body.appendChild(el);
	const tick = () => {
		el.textContent = (Date.now() / 1000).toFixed(3);
		requestAnimationFrame(tick);
	};
	tick();
});

// Wait for the first decoded frame: a canvas or video element with size.
await page.waitForFunction(
	() => [...document.querySelectorAll("canvas,video")].some((e) => e.clientWidth > 100),
	null,
	{ timeout: 30000 },
);
console.log(`first media element after ${Date.now() - t0} ms (page load included)`);

// Let the jitter buffer settle, then sample.
await page.waitForTimeout(5000);
const samples = Number(samplesArg);
for (let i = 0; i < samples; i++) {
	const file = `${outDir}/${browserName}-${i}.png`;
	// Crop to the video and the clock under it, to keep the images small.
	await page.screenshot({ path: file, clip: { x: 240, y: 190, width: 740, height: 510 } });
	console.log(file);
	await page.waitForTimeout(2000);
}
await browser.close();

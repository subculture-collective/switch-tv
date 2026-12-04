// Measure LL-HLS glass-to-glass latency with hls.js in headless Chromium.
// Same method as spike S1: the publisher burns its wall clock into each frame,
// the page shows its own clock under the video, and screenshots capture both.
// Usage: node llhls-measure.mjs <playlist-url> <out-dir> [samples]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const require = createRequire("/home/shared/Work/Switch/moq/package.json");
const { chromium } = require("playwright");

const [src, outDir, samplesArg = "5"] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });

const html = `<!doctype html><body style="margin:0;background:#111">
<video id="v" muted autoplay playsinline style="width:740px;display:block"></video>
<div id="c" style="font:700 48px monospace;color:#0f0;background:#000;padding:8px;width:fit-content"></div>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.20/dist/hls.min.js"></script>
<script>
const v = document.getElementById("v");
const hls = new Hls({ lowLatencyMode: true, liveSyncDuration: 1.0, liveMaxLatencyDuration: 3, maxLiveSyncPlaybackRate: 1.1 });
hls.on(Hls.Events.ERROR, (_, d) => console.error("hls", d.type, d.details, d.fatal));
hls.loadSource(${JSON.stringify(src)});
hls.attachMedia(v);
const c = document.getElementById("c");
const tick = () => { c.textContent = (Date.now() / 1000).toFixed(3); requestAnimationFrame(tick); };
tick();
</script></body>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 760, height: 520 } });
page.on("console", (m) => m.type() === "error" && console.error(`[page] ${m.text()}`));
const t0 = Date.now();
await page.setContent(html);
await page.waitForFunction(() => document.getElementById("v").readyState >= 3 && !document.getElementById("v").paused, null, { timeout: 30000 });
console.log(`playing after ${Date.now() - t0} ms`);
await page.waitForTimeout(8000);
for (let i = 0; i < Number(samplesArg); i++) {
	const file = `${outDir}/llhls-${i}.png`;
	await page.screenshot({ path: file, clip: { x: 0, y: 0, width: 740, height: 500 } });
	const lat = await page.evaluate(() => {
		const v = document.getElementById("v");
		return { buffered: v.buffered.length ? (v.buffered.end(v.buffered.length - 1) - v.currentTime).toFixed(2) : null, rate: v.playbackRate };
	});
	console.log(file, JSON.stringify(lat));
	await page.waitForTimeout(2000);
}
await browser.close();

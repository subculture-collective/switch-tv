// Glass-to-glass latency of the LL-HLS path, by the burned-in clock of spikes S1
// and S3: publishes a 720p30 barcode clock over SRT ingest, plays the stream's
// multivariant playlist with hls.js (low-latency mode, defaults otherwise) in
// headless Chromium, and for every frame shown reads the clock back from it.
// Each rendition is pinned in turn, then hls.js chooses for itself.
//
// Usage: node latency.mjs <web-url> <hls-url> <srt-url> <out-dir> [seconds]
// Needs `make dev`, `make ingest`, `make transcode` and `make packager` running
// (the stream the SRT URL feeds), `npm ci` and Playwright's Chromium in web/.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { barcodeArgs } from "../../web/e2e/publish-barcode.ts";

const [webUrl, hlsUrl, srtUrl, outDir, seconds = "30"] = process.argv.slice(2);
if (!outDir) {
  console.error("usage: node latency.mjs <web-url> <hls-url> <srt-url> <out-dir> [seconds]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const web = new URL("../../web/", import.meta.url);
const { chromium } = createRequire(new URL("package.json", web))("@playwright/test");
const hlsJs = fileURLToPath(new URL("node_modules/hls.js/dist/hls.min.js", web));

const publisher = spawn("ffmpeg", barcodeArgs(srtUrl), { stdio: "ignore" });
const browser = await chromium.launch();
try {
  const levels = await waitForRenditions();
  console.log(`renditions: ${levels.join("p, ")}p`);
  const results = [];
  for (const want of [...levels, "auto"]) results.push(await measure(want));
  writeFileSync(`${outDir}/latency.json`, JSON.stringify(results, null, 2));
} finally {
  await browser.close();
  const exited = once(publisher, "exit");
  publisher.kill("SIGINT");
  await exited;
}

/** The heights the multivariant playlist lists, once it lists the whole ladder. */
async function waitForRenditions() {
  for (let i = 0; i < 60; i++) {
    const playlist = await fetch(hlsUrl)
      .then((r) => (r.ok ? r.text() : ""))
      .catch(() => "");
    const heights = [...playlist.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m) => Number(m[1]));
    if (heights.length >= 3) return heights;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`no ladder at ${hlsUrl}`);
}

async function measure(want) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  // A page of the web app, for the barcode reader its server provides.
  await page.goto(`${webUrl}/e2e/blank.html`);
  await page.addScriptTag({ path: hlsJs });
  const started = Date.now();
  await page.evaluate(
    ({ url, want }) => {
      const video = document.createElement("video");
      Object.assign(video, { muted: true, autoplay: true, playsInline: true });
      video.style.cssText = "width:1280px;display:block";
      document.body.replaceChildren(video);
      document.body.style.margin = "0";
      const hls = new window.Hls({ lowLatencyMode: true });
      window.hls = hls;
      window.stalls = 0;
      window.errors = [];
      hls.on(window.Hls.Events.ERROR, (_, data) => window.errors.push(data.details));
      if (want !== "auto") {
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
          hls.currentLevel = hls.levels.findIndex((level) => level.height === want);
        });
      }
      hls.loadSource(url);
      hls.attachMedia(video);
    },
    { url: hlsUrl, want },
  );
  await page.waitForFunction(
    (want) => {
      const video = document.querySelector("video");
      return video.currentTime > 0 && (want === "auto" || video.videoHeight === want);
    },
    want,
    { timeout: 30_000 },
  );
  const startup = Date.now() - started;
  // Let hls.js settle at its live position.
  await page.waitForTimeout(8_000);
  const sampled = await page.evaluate(
    async (ms) => {
      const { burnedClock, sinceBurned } = await import("/e2e/burned.ts");
      const video = document.querySelector("video");
      const frames = [];
      let stalls = 0;
      const stalled = () => stalls++;
      video.addEventListener("waiting", stalled);
      const until = performance.now() + ms;
      await new Promise((resolve) => {
        setTimeout(resolve, ms + 5_000);
        const onFrame = (_, frame) => {
          const burned = burnedClock(video, video.videoWidth, video.videoHeight)();
          const playing = window.hls.playingDate;
          if (burned !== undefined && playing) {
            const date = playing.getTime() - (video.currentTime - frame.mediaTime) * 1000;
            frames.push({
              latency: sinceBurned(performance.timeOrigin + frame.expectedDisplayTime, burned),
              dateError: sinceBurned(date, burned),
              height: video.videoHeight,
            });
          }
          if (performance.now() < until) video.requestVideoFrameCallback(onFrame);
          else resolve();
        };
        video.requestVideoFrameCallback(onFrame);
      });
      video.removeEventListener("waiting", stalled);
      return {
        frames,
        stalls,
        errors: window.errors,
        targetLatency: window.hls.targetLatency,
        buffered: video.buffered.end(video.buffered.length - 1) - video.currentTime,
      };
    },
    Number(seconds) * 1000,
  );
  await page.screenshot({ path: `${outDir}/llhls-${want}.png` });
  await page.close();

  const spread = (key) => {
    const sorted = sampled.frames.map((f) => f[key]).toSorted((a, b) => a - b);
    const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    return { min: at(0), median: at(0.5), p95: at(0.95), max: at(1) };
  };
  const result = {
    want,
    shown: [...new Set(sampled.frames.map((f) => f.height))],
    frames: sampled.frames.length,
    startupMs: startup,
    latencyMs: spread("latency"),
    dateMinusBurnedMs: spread("dateError"),
    stalls: sampled.stalls,
    errors: sampled.errors,
    targetLatencyS: sampled.targetLatency,
    bufferedS: Number(sampled.buffered.toFixed(2)),
  };
  const text = (s) => `min ${s.min}, median ${s.median}, p95 ${s.p95}, max ${s.max} ms`;
  console.log(
    `${want === "auto" ? `auto (${result.shown.join(", ")}p)` : `${want}p`}: ${result.frames} frames, ` +
      `glass to glass ${text(result.latencyMs)}; playlist date minus burned clock ` +
      `${text(result.dateMinusBurnedMs)}; startup ${startup} ms, ${result.stalls} stalls, ` +
      `buffer ${result.bufferedS} s${result.errors.length ? `, errors ${result.errors}` : ""}`,
  );
  return result;
}

// Spike S7 harness. Opens two guests in a LiveKit room, optionally the browser
// compositor and a viewer on our watch page, lets them settle, then samples for
// --window seconds and prints one JSON result.
//
//   --page      URL of the built S7 page
//   --lk        LiveKit URL (ws://...)
//   --tokens    comma-separated join tokens: guest a, guest b[, compositor]
//   --whip      WHIP URL for the browser compositor (omit for no compositor page)
//   --watch     URL of our watch page playing the program feed (omit for no viewer)
//   --codec     vp8 or h264 for the guests          default vp8
//   --window    seconds to sample                    default 60
//   --settle    seconds to wait before sampling      default 10
//   --label     free text copied into the result
//   --shot      file for a screenshot of the viewer at the end
//   --cgroup    cgroup directory of an external compositor (a container), for CPU and memory
//   --viewer-width  viewport width of viewers (1312); a narrow one makes the player pick a lower rung
//   --joins     after the window, open this many fresh viewers one after another and time
//               each from navigation to its first readable guest frame, and to the first
//               frame within 50 ms of the steady delay
//
// The browser compositor runs in its own browser process, so its CPU can be told apart.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { stats } from "../s1-impairment/metrics.mjs";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { chromium } = require("@playwright/test");

const { values: opt } = parseArgs({
  options: Object.fromEntries(
    [
      "page",
      "lk",
      "tokens",
      "whip",
      "watch",
      "codec",
      "window",
      "settle",
      "label",
      "simulcast",
      "shot",
      "cgroup",
      "joins",
      "viewer-width",
    ].map((n) => [n, { type: "string" }]),
  ),
});
const windowS = Number(opt.window ?? 60);
const settleS = Number(opt.settle ?? 10);
const [tokA, tokB, tokC] = opt.tokens.split(",");

const launchArgs = [
  "--autoplay-policy=no-user-gesture-required",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];
const browser = await chromium.launch({ args: launchArgs });
const errors = [];

// CPU seconds and resident memory of a process and its descendants, from /proc.
const tick = 100; // USER_HZ
function processTree(root) {
  const children = new Map();
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const entry = {
        pid,
        ppid: f[1],
        cpu: (Number(f[11]) + Number(f[12])) / tick,
        rss: Number(f[21]) * 4096,
      };
      if (!children.has(entry.ppid)) children.set(entry.ppid, []);
      children.get(entry.ppid).push(entry);
    } catch {}
  }
  let cpu = 0;
  let rss = 0;
  const walk = (pid) => {
    for (const c of children.get(String(pid)) ?? []) {
      cpu += c.cpu;
      rss += c.rss;
      walk(c.pid);
    }
  };
  walk(root);
  return { cpu, rss };
}
function cgroupUsage(dir) {
  const usec = Number(/usage_usec (\d+)/.exec(readFileSync(`${dir}/cpu.stat`, "utf8"))[1]);
  return { cpu: usec / 1e6, rss: Number(readFileSync(`${dir}/memory.current`, "utf8")) };
}

async function open(url, label, on = browser) {
  const context = await on.newContext({ viewport: { width: 1312, height: 820 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${label}: ${e}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${label}: ${m.text()}`));
  await page.goto(url);
  return page;
}
const stagePage = (role, name, token) => {
  const u = new URL(opt.page);
  for (const [k, v] of Object.entries({
    role,
    name,
    token,
    lk: opt.lk,
    codec: opt.codec ?? "vp8",
    simulcast: opt.simulcast ?? "1",
  }))
    u.searchParams.set(k, v);
  if (role === "compositor") u.searchParams.set("whip", opt.whip);
  return u.toString();
};

/** Samples the player canvas: the guest-a tile of the composite and the compositor's own clock. */
function viewerSampler() {
  const state = { a: [], comp: [] };
  window.__s7 = state;
  const read = (canvas, y, x0, w) => {
    const surface = new OffscreenCanvas(1280, 1).getContext("2d", { willReadFrequently: true });
    surface.drawImage(
      canvas,
      x0 * canvas.width,
      y * canvas.height,
      w * canvas.width,
      1,
      0,
      0,
      1280,
      1,
    );
    const row = surface.getImageData(0, 0, 1280, 1).data;
    let word = 0;
    for (let i = 0; i < 32; i++) {
      const green = row[Math.floor(((i + 0.5) * 1280) / 32) * 4 + 1];
      if (green > 80 && green < 175) return null;
      if (green >= 175) word = (word | (1 << i)) >>> 0;
    }
    const value = word & 0xffffff;
    const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
    return check === word >>> 24 ? value : null;
  };
  const age = (v, now) => {
    if (v === null) return null;
    const d = ((now % 16777216) - v + 16777216) % 16777216;
    return d > 60000 ? null : d;
  };
  // Two guests side by side: tiles 640x360 from y=180; a guest's barcode sits
  // 680-720 px down its own frame, so its middle row is 180 + 350 = 530.
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    const canvas = document.querySelector("#player canvas");
    if (!canvas || canvas.width < 320) return;
    const now = Date.now();
    state.a.push([now, age(read(canvas, 530 / 720, 0, 0.5), now)]);
    state.comp.push([now, age(read(canvas, 700 / 720, 0, 1), now)]);
  };
  const tick = () => {
    channel.port2.postMessage(null);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const pages = {};
pages.a = await open(stagePage("guest", "guest-a", tokA), "guest-a");
pages.b = await open(stagePage("guest", "guest-b", tokB), "guest-b");
let compServer;
if (opt.whip) {
  compServer = await chromium.launchServer({ args: launchArgs });
  const compBrowser = await chromium.connect(compServer.wsEndpoint());
  pages.comp = await open(stagePage("compositor", "compositor", tokC), "compositor", compBrowser);
}
const usage = () =>
  compServer ? processTree(compServer.process().pid) : opt.cgroup ? cgroupUsage(opt.cgroup) : null;
if (opt.watch) {
  const context = await browser.newContext({
    viewport: { width: Number(opt["viewer-width"] ?? 1312), height: 820 },
  });
  pages.view = await context.newPage();
  pages.view.on("pageerror", (e) => errors.push(`viewer: ${e}`));
  await pages.view.addInitScript(viewerSampler);
  // Start the viewer once the compositor is sending, so it does not wait on a missing broadcast.
  setTimeout(() => pages.view.goto(opt.watch).catch((e) => errors.push(`viewer: ${e}`)), 4000);
}

await new Promise((r) => setTimeout(r, settleS * 1000));
const from = Date.now();
const usageFrom = usage();
await new Promise((r) => setTimeout(r, windowS * 1000));
const to = Date.now();
const usageTo = usage();

const inWindow = (samples) => samples.filter(([at]) => at >= from && at <= to);
const summarize = (samples) => {
  const s = inWindow(samples);
  const delays = s.map(([, d]) => d).filter((d) => d !== null);
  return {
    frames: s.length,
    fps: Math.round((s.length / windowS) * 10) / 10,
    unreadable: s.length - delays.length,
    ...stats(delays),
  };
};

const result = {
  label: opt.label,
  date: new Date().toISOString(),
  browser: browser.version(),
  windowS,
  codec: opt.codec ?? "vp8",
  guests: {},
};
for (const key of ["a", "b"]) {
  const st = await pages[key].evaluate(() => window.__s7);
  const other = key === "a" ? "guest-b" : "guest-a";
  const inbound = st.inbound[`${other}:video`];
  result.guests[`${other} -> guest-${key}`] = {
    video: summarize(st.video[other] ?? []),
    audioOnsetMs: stats((st.audio[other] ?? []).slice(-windowS)),
    jitterBufferMs:
      inbound && Math.round((inbound.jitterBufferDelay / inbound.jitterBufferEmittedCount) * 1000),
    decoder: inbound?.decoderImplementation,
    resolution: inbound && `${inbound.frameWidth}x${inbound.frameHeight}`,
    errors: st.errors,
  };
}
if (pages.comp) {
  const st = await pages.comp.evaluate(() => window.__s7);
  result.compositor = { whip: st.whip, joined: st.joined, errors: st.errors };
}
if (usageFrom && usageTo) {
  result.compositorCost = {
    cores: Math.round(((usageTo.cpu - usageFrom.cpu) / windowS) * 100) / 100,
    memoryMiB: Math.round(usageTo.rss / 1048576),
  };
}
if (pages.view) {
  const st = await pages.view.evaluate(() => window.__s7);
  result.viewer = { guestA: summarize(st.a), compositor: summarize(st.comp) };
  if (opt.shot) await pages.view.screenshot({ path: opt.shot });
}
if (opt.watch && Number(opt.joins) > 0) {
  const times = [];
  const ages = [];
  const caught = [];
  for (let i = 0; i < Number(opt.joins); i++) {
    const context = await browser.newContext({
      viewport: { width: Number(opt["viewer-width"] ?? 1312), height: 820 },
    });
    const page = await context.newPage();
    await page.addInitScript(viewerSampler);
    const t0 = Date.now();
    await page.goto(opt.watch);
    const first = await page
      .waitForFunction(() => window.__s7.a.find(([, d]) => d !== null), null, {
        timeout: 20000,
        polling: 20,
      })
      .then(
        (h) => h.jsonValue(),
        () => null,
      );
    // Then how long until the picture is within 50 ms of the steady delay.
    const steady = result.viewer.guestA.p50 + 50;
    const caughtUp = await page
      .waitForFunction((limit) => window.__s7.a.find(([, d]) => d !== null && d <= limit), steady, {
        timeout: 20000,
        polling: 20,
      })
      .then(
        (h) => h.jsonValue(),
        () => null,
      );
    times.push(first === null ? null : first[0] - t0);
    ages.push(first === null ? null : first[1]);
    caught.push(caughtUp === null ? null : caughtUp[0] - t0);
    await context.close();
    // Vary where in the keyframe interval the next viewer arrives.
    await new Promise((r) => setTimeout(r, 700 + Math.random() * 1300));
  }
  result.joins = {
    msToFirstFrame: times,
    ageOfFirstFrame: ages,
    msToSteadyDelay: caught,
    ...stats(times.filter((t) => t !== null)),
    failed: times.filter((t) => t === null).length,
  };
}
// Page URLs carry join tokens.
result.errors = errors.slice(0, 20).map((e) => e.replace(/eyJ[\w.-]+/g, "<token>"));
console.log(JSON.stringify(result, null, 2));
await browser.close();
await compServer?.close();

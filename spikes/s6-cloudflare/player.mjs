// Spike S6: plays one broadcast with the switch-tv player (web/player) in headless
// Chromium and prints what happened as JSON: the WebTransport protocol the relay
// chose, time to first picture, latency readings and the age of the frame on screen.
//
// Usage: node player.mjs <web-url> <relay-url> <broadcast> [seconds] [screenshot.png]
// <web-url> is a `vite` server of web/. interop.sh starts one. For a relay with a
// self-signed certificate (ECDSA, valid 14 days at most), set CERT_SHA256 to its
// SHA-256 fingerprint in hex.
import { createRequire } from "node:module";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { chromium } = require("@playwright/test");

const [webUrl, relayUrl, broadcast, seconds = "15", shot] = process.argv.slice(2);
if (!broadcast) {
  console.error("usage: node player.mjs <web-url> <relay-url> <broadcast> [seconds] [shot.png]");
  process.exit(2);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const logs = [];
let started = Date.now();
const at = () => ((Date.now() - started) / 1000).toFixed(1);
page.on("console", (m) => logs.push({ type: m.type(), text: `${at()}s ${m.text()}`.slice(0, 300) }));

// Records what each WebTransport session negotiated and how it ended.
await page.addInitScript((certificate) => {
  window.sessions = [];
  const Native = window.WebTransport;
  const since = () => Math.round(performance.now()) / 1000;
  window.WebTransport = class extends Native {
    constructor(url, given) {
      const hash = certificate && {
        algorithm: "sha-256",
        value: Uint8Array.from(certificate.match(/../g), (byte) => parseInt(byte, 16)),
      };
      const options = hash ? { ...given, serverCertificateHashes: [hash] } : given;
      super(url, options);
      const session = {
        offered: options?.protocols ?? [],
        chosen: null,
        openedAt: since(),
        readyAt: null,
        endedAt: null,
        end: null,
      };
      const end = (text) => Object.assign(session, { end: session.end ?? text, endedAt: since() });
      window.sessions.push(session);
      this.ready.then(
        () => Object.assign(session, { readyAt: since(), chosen: this.protocol ?? null }),
        (error) => end(`not ready: ${error.message}`),
      );
      this.closed.then(
        (info) => end(`closed ${info.closeCode} ${info.reason}`),
        (error) => end(`lost: ${error.message}`),
      );
    }
  };
}, process.env.CERT_SHA256 ?? "");

await page.goto(new URL("/e2e/blank.html", webUrl).href);
started = Date.now();
await page.evaluate(
  async ({ relayUrl, broadcast }) => {
    const { createPlayer } = await import("/player/index.ts");
    const container = document.getElementById("probe");
    container.style.width = "1280px";
    const player = createPlayer(container, { relayUrl, broadcast, muted: true });
    window.probe = { player, latencies: [], errors: [], rungs: [] };
    player.on("latency", (value) => window.probe.latencies.push(value.ms));
    player.on("error", (value) => window.probe.errors.push(`${value.code}: ${value.message}`));
    player.on("rung", (value) => window.probe.rungs.push(`${value.width}x${value.height}`));
  },
  { relayUrl, broadcast },
);

const canvas = page.locator("#probe canvas");
const playing = await page
  .waitForFunction(() => window.probe.latencies.length > 0, null, { timeout: 30_000 })
  .then(() => true)
  .catch(() => false);
const startupMs = playing ? Date.now() - started : null;

const ages = [];
let changes = 0;
let samples = 0;
if (playing) {
  let last = await canvas.screenshot();
  for (let i = 0; i < Number(seconds) * 2; i++) {
    await page.waitForTimeout(500);
    const next = await canvas.screenshot();
    samples++;
    if (!next.equals(last)) changes++;
    last = next;
    const age = await page.evaluate(() => {
      const at = window.probe.player.wallClock;
      return at ? Date.now() - at.getTime() : null;
    });
    if (age !== null) ages.push(age);
  }
}
if (shot) await page.screenshot({ path: shot });

const probe = await page.evaluate(() => ({
  sessions: window.sessions,
  latencies: window.probe.latencies,
  errors: window.probe.errors,
  rung: window.probe.rungs.at(-1) ?? null,
}));
const spread = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, min: sorted[0], median: sorted[sorted.length >> 1], max: sorted.at(-1) };
};
console.log(
  JSON.stringify(
    {
      browser: browser.version(),
      playing,
      startupMs,
      rung: probe.rung,
      pictureChanged: `${changes}/${samples}`,
      latencyMs: spread(probe.latencies),
      frameAgeMs: spread(ages),
      errors: probe.errors,
      sessions: probe.sessions,
      // Tokens travel in the URL path; keep them out of the output.
      console: logs
        .filter((line) => line.type === "error" || line.type === "warning")
        .map((line) => `${line.type} ${line.text}`.replace(/eyJ[\w.-]+/g, "<token>"))
        .slice(0, 8),
    },
    null,
    1,
  ),
);
await browser.close();
process.exit(playing ? 0 : 1);

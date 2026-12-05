// The load test: starts a relay that needs tokens, N test publishers and the
// LL-HLS packager on loopback, has M headless viewers (split across the MoQ and
// LL-HLS tiers) and a few browsers watch, and writes a report. Stops everything it
// started. Run it with `make load`, which builds what it needs; README.md here.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, loadavg } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { barcodeArgs } from "../../web/e2e/publish-barcode.ts";
import { watchInBrowsers } from "./browsers.mjs";
import { clockOffset } from "./clock.mjs";
import { parseMedia, parseMultivariant } from "./hls-viewers.mjs";
import { browserViewer, HeadlessViewer, Histogram, markdown, summarize } from "./meter.mjs";
import { plan } from "./plan.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (relative) => path.join(root, relative);
const moq = file(".tools/bin/moq");
const moqViewer = file("tools/load/viewer/target/release/switch-tv-load-viewer");
const hlsViewer = file("tools/load/hls-viewers.mjs");
/** From the last viewer's start until measuring begins: joins and caught-up backlogs. */
const WARMUP_MS = 5_000;
const VIDEO = { width: 1280, height: 720 };

const { values } = parseArgs({
  options: {
    streams: { type: "string", default: "10" },
    viewers: { type: "string", default: "1000" },
    "hls-share": { type: "string", default: "0.5" },
    browsers: { type: "string", default: "2" },
    duration: { type: "string", default: "60" },
    ramp: { type: "string", default: "30" },
    bitrate: { type: "string", default: "3M" },
    "moq-buffer": { type: "string", default: "300" },
    "hls-buffer": { type: "string", default: "1000" },
    port: { type: "string", default: "4800" },
    control: { type: "string" },
    metrics: { type: "boolean", default: false },
    out: { type: "string" },
  },
});
const number = (name, min, max = Number.MAX_SAFE_INTEGER) => {
  const value = Number(values[name]);
  if (!(value >= min && value <= max))
    throw new Error(`--${name}: ${values[name]} is out of range`);
  return value;
};
const options = {
  streams: number("streams", 1),
  viewers: number("viewers", 0),
  hlsShare: number("hls-share", 0, 1),
  browsers: number("browsers", 0),
  durationMs: number("duration", 1) * 1000,
  rampMs: number("ramp", 0) * 1000,
  bufferMs: { moq: number("moq-buffer", 0), hls: number("hls-buffer", 0) },
};
const base = number("port", 1024, 65_000);
const ports = {
  relay: base,
  auth: base + 1,
  web: base + 2,
  hls: base + 3,
  mediamtxHls: base + 4,
  mediamtxSrt: base + 5,
  ...(values.metrics ? { relayMetrics: base + 6, packagerMetrics: base + 7 } : {}),
};
const { streams, processes, views, moqViewers, hlsViewers } = plan(options);
const wantsHls = hlsViewers > 0 || views.some((v) => v.tier === "hls");

const startedAt = new Date().toISOString();
const out = path.resolve(values.out ?? file(`.tools/load/${startedAt.replace(/[:.]/g, "-")}`));
const logs = path.join(out, "logs");
mkdirSync(logs, { recursive: true });
const signingKey = path.join(out, "signing.jwk");
const relayUrl = `http://127.0.0.1:${ports.relay}`;
const webUrl = `http://127.0.0.1:${ports.web}`;
const playlist = (stream) => `http://127.0.0.1:${ports.hls}/${stream}/index.m3u8`;
// The moq binaries refuse to start with an unknown MOQ_* variable in their environment.
for (const name of Object.keys(process.env)) if (name.startsWith("MOQ_")) delete process.env[name];

const children = new Set();
const failures = [];
let stopping = false;

/** Starts a process in a group of its own, so that stopping it stops what it starts. */
function start(name, command, args, { vars, cwd, stdin = "ignore", stdout } = {}) {
  const log = openSync(path.join(logs, `${name}.log`), "a");
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...vars },
    detached: true,
    stdio: [stdin, stdout ?? log, log],
  });
  closeSync(log);
  child.on("error", (error) => failures.push(`${name}: ${error.message}`));
  child.done = new Promise((resolve) => child.on("close", resolve));
  children.add(child);
  return child;
}

/** A process the run needs until the end. */
function service(name, command, args, settings) {
  const child = start(name, command, args, settings);
  child.on("exit", (code, signal) => {
    if (!stopping) failures.push(`${name} exited during the run (${signal ?? code}); see logs/`);
  });
  return child;
}

async function stop() {
  stopping = true;
  const signal = (name) => {
    for (const child of children) {
      try {
        process.kill(-child.pid, name);
      } catch {
        // The whole group has gone.
      }
    }
  };
  signal("SIGTERM");
  const closed = Promise.all([...children].map((c) => c.done));
  await Promise.race([closed, sleep(10_000, undefined, { ref: false })]);
  signal("SIGKILL");
}

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(name, () => stop().then(() => process.exit(130)));
}

function moqSync(...args) {
  return execFileSync(moq, args, { encoding: "utf8" }).trim();
}

const tokenSeconds = Math.ceil((options.rampMs + options.durationMs) / 1000) + 900;
const sign = (scope, stream) =>
  moqSync("auth", "sign", "--key", signingKey, `--${scope}`, stream, "--ttl", `${tokenSeconds}s`);

/** Calls `ready` until it returns true. */
async function until(what, ready, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready().catch(() => false))) {
    if (failures.length) throw new Error(failures[0]);
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; see ${logs}`);
    await sleep(500);
  }
}

const fetched = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`${response.status}`);
  return response.text();
};

/** Fails if something else holds a port, rather than measure whatever that is. */
async function checkPorts() {
  for (const port of Object.values(ports)) {
    const tcp = createServer().listen(port, "127.0.0.1");
    await once(tcp, "listening");
    tcp.close();
    const udp = createSocket("udp4");
    udp.bind(port, "127.0.0.1");
    await once(udp, "listening");
    udp.close();
  }
}

async function startStack() {
  moqSync("auth", "generate", "--algorithm", "EdDSA", "--out", signingKey);
  service("relay-auth", moq, [
    ...["auth", "serve", "--listen", `127.0.0.1:${ports.auth}`, "--key", signingKey],
  ]);
  service("relay", file(".tools/bin/moq-relay"), [file("dev/relay-auth.toml")], {
    vars: {
      MOQ_AUTH_URL: `http://127.0.0.1:${ports.auth}/`,
      MOQ_LISTEN: `127.0.0.1:${ports.relay}`,
      MOQ_WEB_HTTP_LISTEN: `127.0.0.1:${ports.relay}`,
      ...(values.metrics ? { MOQ_INTERNAL_LISTEN: `127.0.0.1:${ports.relayMetrics}` } : {}),
    },
  });
  await until("the relay", () => fetched(`${relayUrl}/certificate.sha256`));

  for (const stream of streams) {
    const encoder = service(
      `encode-${stream}`,
      "ffmpeg",
      barcodeArgs("-", { ...VIDEO, bitrate: values.bitrate }),
      { stdout: "pipe" },
    );
    service(
      `publish-${stream}`,
      moq,
      ["--connect", relayUrl, "--broadcast", stream, "import", "ts"],
      { vars: { MOQ_CONNECT_TOKEN: sign("publish", stream) }, stdin: encoder.stdout },
    );
    // The importer has its own end of the pipe; ours would keep ffmpeg writing without it.
    encoder.stdout.destroy();
  }
  for (const stream of streams) {
    await until(`${stream} on the relay`, async () => {
      const args = ["--connect", relayUrl, "--broadcast", stream, "fetch", "catalog.json"];
      const vars = { ...process.env, MOQ_CONNECT_TOKEN: sign("subscribe", stream) };
      const { stdout } = await promisify(execFile)(moq, args, { env: vars, timeout: 5_000 });
      return Boolean(JSON.parse(stdout).video);
    });
  }

  if (wantsHls) {
    service(
      "packager",
      file("services/packager/packager.sh"),
      streams.map((stream) => `${stream}:source-only`),
      {
        vars: {
          RELAY_URL: relayUrl,
          RELAY_SIGNING_KEY: signingKey,
          RELAY_SUBSCRIBE_TTL: `${tokenSeconds}s`,
          HLS_LISTEN: `127.0.0.1:${ports.hls}`,
          MEDIAMTX_HLS_PORT: String(ports.mediamtxHls),
          MEDIAMTX_SRT_PORT: String(ports.mediamtxSrt),
          ...(values.metrics
            ? { MEDIAMTX_METRICS_ADDR: `127.0.0.1:${ports.packagerMetrics}` }
            : {}),
        },
      },
    );
    for (const stream of streams) {
      // The first run compiles the packager.
      await until(
        `the LL-HLS playlist of ${stream}`,
        async () => {
          const url = playlist(stream);
          const { video } = parseMultivariant(await fetched(url), url);
          return parseMedia(await fetched(video)).parts.length > 0;
        },
        600_000,
      );
    }
  }

  if (views.length > 0) {
    service(
      "web",
      file("web/node_modules/.bin/vite"),
      ["--host", "127.0.0.1", "--port", String(ports.web), "--strictPort"],
      // The web server passes /api to controld, so the players' QoE reaches it.
      { cwd: file("web"), vars: values.control ? { CONTROL_URL: values.control } : {} },
    );
    await until("the web server", () => fetched(`${webUrl}/e2e/blank.html`));
  }
}

const subscribeUrl = (stream) => `${relayUrl}/?jwt=${sign("subscribe", stream)}`;

/** Each stream's capture clock minus its burned clock, in milliseconds (clock.mjs). */
async function clockOffsets() {
  const offsets = await Promise.all(
    streams.map((stream) => clockOffset(subscribeUrl(stream), stream, VIDEO)),
  );
  return new Map(streams.map((stream, i) => [stream, offsets[i]]));
}

/** Runs the viewer processes and browsers, and returns the report's tiers. */
async function watch(from, end, offsets) {
  const latency = { moq: new Histogram(), hls: new Histogram() };
  const headless = { moq: [], hls: [] };
  const viewerProcesses = processes.map(({ tier, stream, viewers }, i) => {
    const meters = Array.from(
      { length: viewers },
      () =>
        new HeadlessViewer({
          bufferMs: options.bufferMs[tier],
          from,
          until: end,
          latency: latency[tier],
        }),
    );
    headless[tier].push(...meters);
    const timing = ["--viewers", String(viewers), "--ramp-ms", String(options.rampMs)];
    timing.push("--until-ms", String(end));
    const name = `viewers-${tier}-${i}`;
    // The load test's stack is on loopback.
    const moqTarget = ["--url", relayUrl, "--bind", "127.0.0.1:0"];
    const child =
      tier === "moq"
        ? start(name, moqViewer, [...moqTarget, "--broadcast", stream, ...timing], {
            vars: { LOAD_TOKEN: sign("subscribe", stream) },
            stdout: "pipe",
          })
        : start(name, process.execPath, [hlsViewer, "--url", playlist(stream), ...timing], {
            stdout: "pipe",
          });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const [kind, viewer, a, b, c] = line.split("\t");
      const meter = meters[Number(viewer)];
      if (kind === "start") meter.start(Number(a));
      // Dated from when the picture was drawn, not by the catalog's later clock.
      else if (kind === "media") meter.media(Number(a) - offsets.get(stream), Number(b), Number(c));
      else if (kind === "error") meter.error(b);
    });
    const overdue = setTimeout(() => child.kill("SIGKILL"), end - Date.now() + 30_000);
    return Promise.all([child.done, once(lines, "close")]).then(([code]) => {
      clearTimeout(overdue);
      if (code !== 0 && !stopping) failures.push(`${name} failed (${code}); see logs/`);
    });
  });
  const browsers = watchInBrowsers(
    webUrl,
    views.map(({ tier, stream }) => ({
      tier,
      broadcast: stream,
      url: tier === "moq" ? subscribeUrl(stream) : playlist(stream),
      // With a control plane, the MoQ players run as on the watch page: they may fall back.
      ...(values.control && tier === "moq" ? { hlsUrl: playlist(stream), qoe: "/api/qoe" } : {}),
    })),
    { from, until: end },
  );
  const [seen] = await Promise.all([browsers, ...viewerProcesses]);

  const tiers = [];
  for (const [tier, label] of [
    ["moq", "MoQ"],
    ["hls", "LL-HLS"],
  ]) {
    const asked = tier === "moq" ? moqViewers : hlsViewers;
    if (asked > 0) {
      const results = headless[tier].map((meter) => meter.finish());
      tiers.push(summarize(`${label} headless`, asked, results, latency[tier]));
    }
    const behind = new Histogram();
    const results = seen
      .filter((_, i) => views[i].tier === tier)
      .map((page) => browserViewer(page, { from, until: end, latency: behind }));
    if (results.length > 0) {
      tiers.push(summarize(`${label} browser`, results.length, results, behind));
    }
  }
  const changes = seen.map((page, i) => ({
    broadcast: views[i].broadcast,
    tier: views[i].tier,
    changes: page.tiers ?? [],
  }));
  return { tiers, changes };
}

function commit() {
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  return `${git("rev-parse", "--short", "HEAD")}${git("status", "--porcelain") ? " plus uncommitted changes" : ""}`;
}

const load = () => loadavg()[0].toFixed(1);

async function main() {
  for (const needed of [moq, moqViewer]) {
    if (!existsSync(needed)) throw new Error(`${needed} is missing; run through \`make load\``);
  }
  await checkPorts();
  console.log(
    `load: ${streams.length} streams, ${moqViewers} MoQ and ${hlsViewers} LL-HLS viewers, ${views.length} browsers; ${out}`,
  );
  await startStack();
  const offsets = await clockOffsets();
  const loadAtStart = load();
  const from = Date.now() + options.rampMs + WARMUP_MS;
  const end = from + options.durationMs;
  console.log(
    `load: streams are up; watching for ${Math.round((end - Date.now()) / 1000)} s (ramp, settling, measurement)`,
  );
  const { tiers, changes } = await watch(from, end, offsets);
  const loadAtEnd = load();
  // A stream that has died by now still leaves the run's figures to report.
  const offsetsAtEnd = await clockOffsets().catch((error) => {
    failures.push(`clock after the run: ${error.message}`);
    return new Map();
  });
  const run = {
    startedAt,
    commit: commit(),
    streams: streams.length,
    video: `${VIDEO.width}x${VIDEO.height} at 30 fps, H.264 ${values.bitrate} with AAC`,
    viewers: moqViewers + hlsViewers,
    moqViewers,
    hlsViewers,
    browsers: options.browsers,
    durationS: options.durationMs / 1000,
    rampS: options.rampMs / 1000,
    warmupS: WARMUP_MS / 1000,
    bufferMs: options.bufferMs,
    clockOffsetMs: streams.map((stream) => ({
      stream,
      atStart: offsets.get(stream),
      atEnd: offsetsAtEnd.get(stream),
    })),
    host: { cpus: availableParallelism(), loadAtStart, loadAtEnd },
  };
  for (const tier of tiers) {
    if (tier.started < tier.asked) {
      failures.push(`${tier.name}: ${tier.asked - tier.started} viewers never got media`);
    }
  }
  run.control = values.control;
  const report = { run, tiers, browserTiers: changes, failures: [...failures] };
  writeFileSync(path.join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(path.join(out, "report.md"), markdown(report));
  console.log(`\n${markdown(report)}\nload: report in ${out}`);
}

try {
  await main();
} catch (error) {
  failures.push(error.message);
  console.error(`load: ${error.message}`);
} finally {
  await stop();
}
process.exit(failures.length ? 1 : 0);

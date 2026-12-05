// The probe: plays a test stream around the clock, with one headless viewer on
// MoQ and one on LL-HLS (the load test's, in tools/load), and serves what they see
// as Prometheus metrics. What alerts on them, and how to install it, is in
// ../monitoring/README.md.
//
// Environment (all optional):
//   PROBE_RELAY_URL  the relay                      default http://127.0.0.1:4480
//   PROBE_BROADCAST  the test stream                default probe.hang
//   PROBE_HLS_URL    its multivariant playlist      default http://127.0.0.1:4470/<broadcast>/index.m3u8
//   PROBE_LISTEN     address that serves /metrics   default 127.0.0.1:9107
//   PROBE_TOKEN      a token that may subscribe to the stream, if the relay needs one
//   PROBE_VIEWER     the headless MoQ viewer        default the load test's release build
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** The stream is not playing once no media has come for this long. */
export const GAP_MS = 2_000;
/** A session that has had no media for this long is replaced. */
const REPLACE_MS = 30_000;
/** Each session ends after this, so that joining is probed as well as playing. */
const SESSION_MS = 600_000;
/** Sessions that fail at once start this far apart. */
const RETRY_MS = 2_000;
/** At most one error line per tier in this long goes to the log. */
const LOG_EVERY_MS = 10_000;

/** Latency histogram bounds, seconds. The alerts' thresholds, 0.5 and 2, are among them. */
const BUCKETS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 2.5, 3, 4, 5, 10];

/** What one tier's viewer has seen. `now` is a monotonic clock, in milliseconds. */
export class Tier {
  sessions = 0;
  errors = 0;
  buckets = BUCKETS.map(() => 0);
  count = 0;
  sum = 0;
  #lastAt;
  #played = false;
  #downMs = 0;

  constructor(now) {
    this.#lastAt = now;
  }

  /** Media arrived, `latencyMs` after its capture (NaN if it carried no date). */
  media(latencyMs, now) {
    this.#downMs += this.#overdue(now);
    this.#lastAt = now;
    this.#played = true;
    if (!Number.isFinite(latencyMs)) return;
    // A publisher's catalog clock can run ahead of its picture, which would make a
    // reading negative; a histogram's sum must not fall.
    const seconds = Math.max(0, latencyMs) / 1000;
    this.count++;
    this.sum += seconds;
    for (const [i, bound] of BUCKETS.entries()) if (seconds <= bound) this.buckets[i]++;
  }

  /** How long since media last came. */
  quietMs(now) {
    return now - this.#lastAt;
  }

  playing(now) {
    return this.#played && this.quietMs(now) <= GAP_MS;
  }

  /** All the time without media, past the first `GAP_MS` of each gap. Never falls. */
  downMs(now) {
    return this.#downMs + this.#overdue(now);
  }

  #overdue(now) {
    return Math.max(0, this.quietMs(now) - GAP_MS);
  }
}

/** Takes one line of a viewer's output (tools/load/viewer); returns an error's message. */
export function read(tier, line, now) {
  const [kind, , a, b, c] = line.split("\t");
  if (kind === "media") tier.media(Number(c) - Number(a), now);
  if (kind !== "error") return undefined;
  tier.errors++;
  return b;
}

/** The metrics of `tiers` ({ name: Tier }) in Prometheus's text format. */
export function exposition(tiers, now) {
  const lines = [];
  const family = (name, type, help, samples) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [tier, state] of Object.entries(tiers))
      lines.push(...samples(`tier="${tier}"`, state));
  };
  const one = (name, type, help, value) =>
    family(name, type, help, (label, state) => [`${name}{${label}} ${value(state)}`]);
  one(
    "switchtv_probe_up",
    "gauge",
    `1 while the probe is playing the test stream: media in the last ${GAP_MS / 1000} s.`,
    (state) => Number(state.playing(now)),
  );
  one(
    "switchtv_probe_down_seconds_total",
    "counter",
    `Time without media, past the first ${GAP_MS / 1000} s of each gap.`,
    (state) => state.downMs(now) / 1000,
  );
  one("switchtv_probe_sessions_total", "counter", "Viewer sessions started.", (s) => s.sessions);
  one("switchtv_probe_errors_total", "counter", "Failed sessions and requests.", (s) => s.errors);
  const latency = "switchtv_probe_latency_seconds";
  family(latency, "histogram", "From a frame's capture to the probe having it.", (label, state) => [
    ...BUCKETS.map((le, i) => `${latency}_bucket{${label},le="${le}"} ${state.buckets[i]}`),
    `${latency}_bucket{${label},le="+Inf"} ${state.count}`,
    `${latency}_sum{${label}} ${state.sum}`,
    `${latency}_count{${label}} ${state.count}`,
  ]);
  return `${lines.join("\n")}\n`;
}

const children = new Set();

/** Runs one viewer session after another, forever. */
async function watch(name, tier, command, args, env) {
  let loggedAt = -LOG_EVERY_MS;
  const report = (message) => {
    const now = performance.now();
    if (now - loggedAt < LOG_EVERY_MS) return;
    loggedAt = now;
    console.error(`probe: ${name}: ${message.replace(/jwt=[^&\s]+/g, "jwt=<token>")}`);
  };
  for (;;) {
    const started = performance.now();
    tier.sessions++;
    const timing = ["--viewers", "1", "--ramp-ms", "0", "--until-ms", `${Date.now() + SESSION_MS}`];
    const child = spawn(command, [...args, ...timing], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.add(child);
    const watchdog = setInterval(() => {
      const age = performance.now() - started;
      const quiet = Math.min(age, tier.quietMs(performance.now()));
      if (quiet > REPLACE_MS || age > SESSION_MS + REPLACE_MS) child.kill("SIGKILL");
    }, 1_000);
    createInterface({ input: child.stdout }).on("line", (line) => {
      const error = read(tier, line, performance.now());
      if (error !== undefined) report(error);
    });
    child.on("error", (error) => {
      tier.errors++;
      report(error.message);
    });
    const code = await new Promise((resolve) => child.on("close", resolve));
    if (code > 0) {
      tier.errors++;
      report(`the viewer exited with status ${code}`);
    }
    clearInterval(watchdog);
    children.delete(child);
    await sleep(Math.max(0, RETRY_MS - (performance.now() - started)));
  }
}

function main(env) {
  const relay = env.PROBE_RELAY_URL ?? "http://127.0.0.1:4480";
  const broadcast = env.PROBE_BROADCAST ?? "probe.hang";
  const playlist = env.PROBE_HLS_URL ?? `http://127.0.0.1:4470/${broadcast}/index.m3u8`;
  const listen = new URL(`http://${env.PROBE_LISTEN ?? "127.0.0.1:9107"}`);
  const file = (relative) => fileURLToPath(new URL(relative, import.meta.url));
  const viewer =
    env.PROBE_VIEWER ?? file("../../tools/load/viewer/target/release/switch-tv-load-viewer");
  const { PROBE_TOKEN: token, ...rest } = env;

  const start = performance.now();
  const tiers = { live: new Tier(start), fallback: new Tier(start) };
  const server = createServer((request, response) => {
    if (request.url !== "/metrics") return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
    response.end(exposition(tiers, performance.now()));
  });
  server.listen(Number(listen.port || 80), listen.hostname, () => {
    console.log(`probe: watching ${broadcast}; metrics at ${listen.href}metrics`);
    watch(
      "MoQ",
      tiers.live,
      viewer,
      ["--url", relay, "--broadcast", broadcast],
      token ? { ...rest, LOAD_TOKEN: token } : rest,
    );
    const hls = file("../../tools/load/hls-viewers.mjs");
    watch("LL-HLS", tiers.fallback, process.execPath, [hls, "--url", playlist], rest);
  });

  const was = {};
  setInterval(() => {
    for (const [name, tier] of Object.entries(tiers)) {
      const playing = tier.playing(performance.now());
      if (playing !== (was[name] ?? false)) {
        console.log(`probe: ${name} tier ${playing ? "is playing" : "stopped playing"}`);
      }
      was[name] = playing;
    }
  }, 1_000);

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      for (const child of children) child.kill("SIGKILL");
      process.exit(0);
    });
  }
}

if (import.meta.main) main(process.env);

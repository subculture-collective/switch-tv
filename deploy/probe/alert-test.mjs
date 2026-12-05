// Proves that the probe's alert fires. Runs the rules' unit tests, then a local
// stack: a relay that needs tokens, a test stream, the LL-HLS packager, the probe,
// and Prometheus with the rules (../monitoring/local.sh, which needs Docker). It
// lets the probe play, stops the test stream, waits for SwitchTVProbeNotPlaying to
// fire on both tiers, starts the stream again and waits for the alerts to resolve.
// Takes about 15 minutes. Run it with `make probe-alert`, which builds what it needs.
//
// ALERT_PORT (default 4800) is the first of eight ports: relay, auth, probe, HLS,
// two for MediaMTX, Prometheus and Grafana.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (relative) => `${root}${relative}`;
const moq = file(".tools/bin/moq");
const base = Number(process.env.ALERT_PORT ?? 4800);
const [relay, auth, probe, hls, mediamtxHls, mediamtxSrt, prometheus, grafana] = Array.from(
  { length: 8 },
  (_, i) => base + i,
);
const relayUrl = `http://127.0.0.1:${relay}`;
const broadcast = "probe.hang";
const playlist = `http://127.0.0.1:${hls}/${broadcast}/index.m3u8`;
const logs = file(`.tools/probe-alert/${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(logs, { recursive: true });
// The moq binaries refuse to start with an unknown MOQ_* variable in their environment.
for (const name of Object.keys(process.env)) if (name.startsWith("MOQ_")) delete process.env[name];

const say = (message) => console.log(`${new Date().toISOString()} ${message}`);
const children = new Set();

/** Starts a process in a group of its own, so that stopping it stops what it starts. */
function start(name, command, args, vars = {}) {
  const log = openSync(`${logs}/${name}.log`, "a");
  const child = spawn(command, args, {
    env: { ...process.env, ...vars },
    detached: true,
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  child.on("error", (error) => say(`${name}: ${error.message}`));
  child.done = new Promise((resolve) => child.on("close", resolve));
  children.add(child);
  return child;
}

async function stop(...processes) {
  const signal = (name) => {
    for (const child of processes) {
      try {
        process.kill(-child.pid, name);
      } catch {
        // The whole group has gone.
      }
    }
  };
  signal("SIGTERM");
  const closed = Promise.all(processes.map((child) => child.done));
  await Promise.race([closed, sleep(20_000, undefined, { ref: false })]);
  signal("SIGKILL");
  for (const child of processes) children.delete(child);
}

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(name, () => stop(...children).then(() => process.exit(130)));
}

const fetched = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`${response.status}`);
  return response.text();
};

/** Calls `check` until it returns something true. */
async function until(what, check, timeoutMs, everyMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check().catch(() => undefined);
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; logs in ${logs}`);
    await sleep(everyMs);
  }
}

const alerts = async () =>
  JSON.parse(await fetched(`http://127.0.0.1:${prometheus}/api/v1/alerts`)).data.alerts;
const describe = (list) =>
  list
    .map((a) => `${a.labels.alertname}{tier=${a.labels.tier}} ${a.state}`)
    .sort()
    .join(", ") || "none";
const samples = async () =>
  (await fetched(`http://127.0.0.1:${probe}/metrics`))
    .split("\n")
    .filter((line) =>
      /^switchtv_probe_(up|down|sessions|errors|latency_seconds_(count|sum))/.test(line),
    )
    .join("\n");

/** Waits until `done` accepts the alerts, saying each change of theirs. */
function watchAlerts(what, done, timeoutMs) {
  let last;
  return until(
    what,
    async () => {
      const list = await alerts();
      const now = describe(list);
      if (now !== last) say(`alerts: ${now}`);
      last = now;
      return done(list) && list;
    },
    timeoutMs,
    5_000,
  );
}

const notPlaying = (list) =>
  list.filter((a) => a.labels.alertname === "SwitchTVProbeNotPlaying" && a.state === "firing");

async function main() {
  say("rule unit tests");
  execFileSync(
    "docker",
    [
      ...[
        "run",
        "--rm",
        "--entrypoint",
        "promtool",
        "-v",
        `${file("deploy/monitoring")}:/rules:ro`,
      ],
      ...["-w", "/rules", "prom/prometheus:v3.16.0", "test", "rules", "switch-tv-alerts.test.yml"],
    ],
    { stdio: "inherit" },
  );

  const key = `${logs}/signing.jwk`;
  execFileSync(moq, ["auth", "generate", "--algorithm", "EdDSA", "--out", key]);
  const sign = (scope) =>
    execFileSync(moq, ["auth", "sign", "--key", key, `--${scope}`, broadcast, "--ttl", "2h"], {
      encoding: "utf8",
    }).trim();

  start("relay-auth", moq, ["auth", "serve", "--listen", `127.0.0.1:${auth}`, "--key", key]);
  start("relay", file(".tools/bin/moq-relay"), [file("dev/relay-auth.toml")], {
    MOQ_AUTH_URL: `http://127.0.0.1:${auth}/`,
    MOQ_LISTEN: `127.0.0.1:${relay}`,
    MOQ_WEB_HTTP_LISTEN: `127.0.0.1:${relay}`,
  });
  await until("the relay", () => fetched(`${relayUrl}/certificate.sha256`), 30_000, 500);
  const publish = () =>
    start("stream", file("scripts/publish-test-pattern.sh"), [relayUrl, broadcast], {
      MOQ_BIN: moq,
      MOQ_CONNECT_TOKEN: sign("publish"),
    });
  let stream = publish();
  start("packager", file("services/packager/packager.sh"), [`${broadcast}:source-only`], {
    RELAY_URL: relayUrl,
    RELAY_SIGNING_KEY: key,
    HLS_LISTEN: `127.0.0.1:${hls}`,
    MEDIAMTX_HLS_PORT: String(mediamtxHls),
    MEDIAMTX_SRT_PORT: String(mediamtxSrt),
  });
  // The first run compiles the packager.
  await until("the LL-HLS playlist", () => fetched(playlist), 600_000);

  start("probe", process.execPath, [file("deploy/probe/probe.mjs")], {
    PROBE_RELAY_URL: relayUrl,
    PROBE_BROADCAST: broadcast,
    PROBE_HLS_URL: playlist,
    PROBE_LISTEN: `127.0.0.1:${probe}`,
    PROBE_TOKEN: sign("subscribe"),
  });
  start("monitoring", file("deploy/monitoring/local.sh"), [`probe=127.0.0.1:${probe}`], {
    PROMETHEUS_PORT: String(prometheus),
    GRAFANA_PORT: String(grafana),
  });
  await until(
    "both tiers playing",
    async () => (await samples()).match(/^switchtv_probe_up\{tier="\w+"\} 1$/gm)?.length === 2,
    60_000,
  );
  await until("Prometheus", alerts, 120_000);

  say("both tiers play; watching a healthy stream for 6 minutes");
  const quiet = Date.now() + 360_000;
  while (Date.now() < quiet) {
    const list = await alerts();
    if (list.length > 0) throw new Error(`alerts on a healthy stream: ${describe(list)}`);
    await sleep(10_000);
  }
  say(`no alert, pending or firing. The probe's metrics:\n${await samples()}`);

  say("stopping the test stream");
  await stop(stream);
  const firing = await watchAlerts(
    "SwitchTVProbeNotPlaying to fire on both tiers",
    (list) => notPlaying(list).length === 2,
    480_000,
  );
  say(`fired:\n${JSON.stringify(notPlaying(firing), null, 2)}`);
  say(`the probe's metrics:\n${await samples()}`);

  say("starting the test stream again");
  stream = publish();
  await watchAlerts("the alerts to resolve", (list) => notPlaying(list).length === 0, 240_000);
  say("SwitchTVProbeNotPlaying resolved");
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`probe-alert: ${error.message}`);
} finally {
  await stop(...children);
}
say(`${failed ? "failed" : "passed"}; logs in ${logs}`);
process.exit(failed ? 1 : 0);

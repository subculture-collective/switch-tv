// The recorder end to end: a relay, a 60 s test broadcast with its ladder, and
// recorder.sh writing to a local Garage, checked through the S3 API.
// `make e2e-record` builds and downloads what it needs.
//
// The recorder is killed outright partway through, and later stopped politely,
// and started again each time. The test checks that every rendition lands as
// CMAF segments of about 4 s with capture times, that each restart loses at most
// the segment in progress, that every rendition runs to the end of the
// broadcast, that the recorder starts nothing but `moq` exports, and that its
// exports joining the rungs do not flood the transcoder with
// `fetch failed err=old` (#137). While it records, the test also measures how
// far the newest stored segment is behind live, found the way controld's
// growing playlist finds it (#165): the index.json, then the next segments by
// their metadata.
//
// Environment: E2E_RELAY_PORT, the relay's port (default 4620), and
// E2E_RECORD_S3_PORT, Garage's S3 port (default 4670; its RPC takes the next).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const relayPort = Number(process.env.E2E_RELAY_PORT ?? 4620);
const s3Port = Number(process.env.E2E_RECORD_S3_PORT ?? 4670);
const relayUrl = `http://127.0.0.1:${relayPort}`;
const stream = "rec.hang";
const renditions = ["source", "audio", "480p", "360p"];
const BROADCAST_MS = 60_000;
const SEGMENT_S = 4;
// The export's fragments are whole groups, 1 s on the test pattern.
const GROUP_S = 1;

const s3 = {
  endpoint: `http://127.0.0.1:${s3Port}`,
  bucket: "recordings",
  region: "garage",
  keyId: `GK${randomBytes(12).toString("hex")}`,
  secret: randomBytes(32).toString("hex"),
};
const dir = mkdtempSync(path.join(tmpdir(), "switch-tv-record-"));
const running = new Set();
// Every recorder's output, for failures.
let recorderLog = "";
// The transcoder's `fetch failed` warnings: a recorder joining a rung once made
// thousands a second (#137, services/transcode/README.md#aged-out-groups).
let fetchFailures = 0;

test("a 60 s broadcast is recorded rendition by rendition, through two restarts", {
  timeout: 300_000,
}, async () => {
  // In the test, not in an after hook: the runner calls those once the event
  // loop is empty, which the children's pipes keep it from being.
  try {
    await record();
  } finally {
    await Promise.all([...running].map((child) => stop(child)));
    rmSync(dir, { recursive: true, force: true });
  }
});

async function record() {
  startGarage();
  start(`${root}.tools/bin/moq-relay`, [`${root}dev/relay.toml`], {
    MOQ_LISTEN: `127.0.0.1:${relayPort}`,
    MOQ_WEB_HTTP_LISTEN: `127.0.0.1:${relayPort}`,
  });
  await until(
    async () => (await fetch(`${relayUrl}/certificate.sha256`).catch(() => {}))?.ok,
    "moq-relay",
  );
  await until(
    () =>
      get("missing").then(
        () => true,
        () => false,
      ),
    "Garage",
  );

  // Built before the clock starts, so that restarts take as long as a deploy's.
  const build = spawnSync("cargo", ["build", "--release", "--locked", "-p", "switch-tv-recorder"], {
    cwd: `${root}services`,
    stdio: "inherit",
  });
  assert.equal(build.status, 0, "cargo build");

  const published = Date.now();
  const publisher = start(`${root}scripts/publish-test-pattern.sh`, [relayUrl, stream], {
    MOQ_BIN: `${root}.tools/bin/moq`,
  });
  start(`${root}services/transcode/transcode.sh`, [stream], { RELAY_URL: relayUrl });
  let recorder = startRecorder();
  await until(
    () => recorder.folders.size === renditions.length,
    "every rendition recording",
    60_000,
  );
  const recording = [...recorder.folders][0].split("/").slice(0, -2).join("/");

  // Nothing is encoded again: the recorder runs exports and nothing else.
  const children = childCommands(recorder.child.pid);
  assert.ok(children.length >= renditions.length, `children: ${children}`);
  for (const command of children) assert.match(command, /\/moq .*export .*fmp4/);

  await sleep(published + 22_000 - Date.now());
  const killed = Date.now();
  await stop(recorder.child, "SIGKILL");
  recorder = startRecorder();
  await until(
    () => recorder.folders.size === renditions.length,
    "recording again after a kill",
    30_000,
  );

  await sleep(published + 42_000 - Date.now());
  const stopped = Date.now();
  await stop(recorder.child, "SIGTERM");
  assert.equal(recorder.child.exitCode, 0, recorder.log.slice(-2_000));
  recorder = startRecorder();
  await until(
    () => recorder.folders.size === renditions.length,
    "recording again after a stop",
    30_000,
  );

  // Let it settle, then sample eight times, a second apart.
  await sleep(4_000);
  const lags = [];
  for (let i = 0; i < 8; i++) {
    const lag = await newestLag(recording);
    if (lag !== null) lags.push(lag);
    await sleep(1_000);
  }
  lags.sort((a, b) => a - b);
  console.log(
    `newest stored segment behind live: min ${lags[0]?.toFixed(1)} s, median ${lags[(lags.length / 2) | 0]?.toFixed(1)} s, max ${lags.at(-1)?.toFixed(1)} s (${lags.length} samples)`,
  );
  // A segment is 4 s (a cut waits for a keyframe, so up to 5), then its upload.
  assert.ok(lags.length >= 6, `${lags.length} samples`);
  assert.ok(
    lags.at(-1) <= SEGMENT_S + GROUP_S + 3,
    `the newest segment is ${lags.at(-1)} s behind live`,
  );

  await sleep(published + BROADCAST_MS - Date.now());
  const ended = Date.now();
  await stop(publisher);
  await until(() => recorder.ended.size === renditions.length, "every rendition ended", 30_000);
  await stop(recorder.child, "SIGTERM");
  // An aged-out group is refused, not a failure; other failures are rare.
  assert.ok(fetchFailures <= 10, `the transcoder logged ${fetchFailures} fetch failures`);
  const when = (t) => new Date(t).toISOString();
  console.log(
    `published ${when(published)}, killed ${when(killed)}, stopped ${when(stopped)}, ended ${when(ended)}`,
  );

  const indexes = {};
  for (const name of renditions) {
    const index = JSON.parse(await get(`${recording}/${name}/index.json`));
    indexes[name] = index;
    const segments = index.segments;
    const report = `${name}: ${segments.map((s) => `${s.capture} ${seconds(s).toFixed(3)}`).join("\n")}`;
    assert.equal(index.ended, true, `${name} ended`);
    // 60 s in 4 s segments, less what two restarts and the start-up cost.
    assert.ok(
      segments.length >= 11 && segments.length <= 18,
      `${segments.length} segments\n${report}`,
    );
    for (const [i, segment] of segments.entries()) {
      assert.equal(segment.uri, `${String(i + 1).padStart(6, "0")}.m4s`);
      const capture = Date.parse(segment.capture);
      assert.ok(
        capture >= published - 2_000 && capture <= ended,
        `${name} ${segment.capture} in the broadcast`,
      );
      // A cut waits for a keyframe, so a segment can run one group over.
      assert.ok(
        seconds(segment) <= SEGMENT_S + GROUP_S + 0.05,
        `${name} #${i + 1} is ${seconds(segment)} s`,
      );
      if (i > 0) {
        const previous = segments[i - 1];
        const gap = (capture - Date.parse(previous.capture)) / 1000 - seconds(previous);
        assert.ok(gap > -0.05, `${name} overlaps after #${i}\n${report}`);
      }
    }
    // The kill loses the segment in progress and the restart; the stop only the
    // restart, since the recorder uploads what it holds first.
    // Segments are otherwise back to back.
    // A gap begins where the stored media ends: up to two segments (one being
    // cut, one being uploaded) and the ladder's delay before the restart.
    const near = (at, wall) => at >= wall - 2 * SEGMENT_S * 1000 - 4_000 && at <= wall + 2_000;
    for (const gap of gaps(segments)) {
      const why = `${name} lost ${gap.seconds} s at ${when(gap.at)} (killed ${when(killed)}, stopped ${when(stopped)})\n${report}`;
      if (near(gap.at, killed)) assert.ok(gap.seconds <= SEGMENT_S + GROUP_S + 3, why);
      else if (near(gap.at, stopped)) assert.ok(gap.seconds <= 3, why);
      else assert.fail(why);
    }

    // The segments play as one CMAF track from their initialization segment.
    const media = [await get(`${recording}/${name}/${segments[0].init}`, true)];
    for (const segment of segments)
      media.push(await get(`${recording}/${name}/${segment.uri}`, true));
    const probe = spawnSync(
      "ffprobe",
      "-v error -count_packets -show_entries stream=codec_type,nb_read_packets -of json -".split(
        " ",
      ),
      { input: Buffer.concat(media), encoding: "utf8", maxBuffer: 1 << 26 },
    );
    const [track] = JSON.parse(probe.stdout).streams;
    const recorded = segments.reduce((total, s) => total + seconds(s), 0);
    const perSecond = Number(track.nb_read_packets) / recorded;
    const lost = gaps(segments).map(
      (g) => `${g.seconds.toFixed(2)} s at ${new Date(g.at).toISOString()}`,
    );
    console.log(
      `${name}: ${segments.length} segments, ${recorded.toFixed(2)} s, ${perSecond.toFixed(2)} packets/s, ` +
        `${segments[0].capture} to ${new Date(Date.parse(segments.at(-1).capture) + seconds(segments.at(-1)) * 1000).toISOString()}, ` +
        `lost ${lost.join(", ") || "nothing"}`,
    );
    // Every frame the relay carried. In software (CI) OpenH264 skips pictures
    // in the rungs (services/transcode/ladder.e2e.mjs), so only the source is exact.
    if (name === "source")
      assert.ok(Math.abs(perSecond - 30) < 1, `${name} ${perSecond} frames a second`);
    else if (index.kind === "video")
      assert.ok(perSecond > 20 && perSecond < 31, `${name} ${perSecond} frames a second`);
    else
      assert.ok(Math.abs(perSecond - 48_000 / 1024) < 1, `${name} ${perSecond} packets a second`);
  }

  // No rendition is cut short when the broadcast ends.
  const end = (name) => {
    const last = indexes[name].segments.at(-1);
    return Date.parse(last.capture) + seconds(last) * 1000;
  };
  for (const name of renditions) {
    const behind = (end("source") - end(name)) / 1000;
    console.log(`${name} ends ${behind.toFixed(3)} s before the source`);
    assert.ok(Math.abs(behind) <= GROUP_S + 0.1, `${name} ends ${behind} s before the source`);
  }
  assert.ok(
    end("source") >= ended - 3_000,
    `the source ends ${(ended - end("source")) / 1000} s early`,
  );
}

/** Where consecutive segments leave media out, longer than a frame. */
function gaps(segments) {
  const found = [];
  for (let i = 1; i < segments.length; i++) {
    const previous = segments[i - 1];
    const at = Date.parse(previous.capture) + seconds(previous) * 1000;
    const gap = (Date.parse(segments[i].capture) - at) / 1000;
    if (gap > 0.05) found.push({ at, seconds: gap });
  }
  return found;
}

function seconds(segment) {
  return segment.duration / segment.timescale;
}

function startGarage() {
  const config = path.join(dir, "garage.toml");
  writeFileSync(
    config,
    [
      `metadata_dir = "${dir}/meta"`,
      `data_dir = "${dir}/data"`,
      `db_engine = "sqlite"`,
      "replication_factor = 1",
      `rpc_bind_addr = "127.0.0.1:${s3Port + 1}"`,
      `rpc_public_addr = "127.0.0.1:${s3Port + 1}"`,
      `rpc_secret = "${randomBytes(32).toString("hex")}"`,
      "[s3_api]",
      `s3_region = "${s3.region}"`,
      `api_bind_addr = "127.0.0.1:${s3Port}"`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return start(
    `${root}.tools/bin/garage`,
    ["-c", config, "server", "--single-node", "--default-bucket"],
    {
      GARAGE_DEFAULT_ACCESS_KEY: s3.keyId,
      GARAGE_DEFAULT_SECRET_KEY: s3.secret,
      GARAGE_DEFAULT_BUCKET: s3.bucket,
      RUST_LOG: "warn",
    },
  );
}

function startRecorder() {
  const recorder = { folders: new Set(), ended: new Set(), log: "" };
  recorder.child = start(`${root}services/recorder/recorder.sh`, [stream], {
    RELAY_URL: relayUrl,
    RECORD_S3_ENDPOINT: s3.endpoint,
    RECORD_S3_BUCKET: s3.bucket,
    RECORD_S3_REGION: s3.region,
    AWS_ACCESS_KEY_ID: s3.keyId,
    AWS_SECRET_ACCESS_KEY: s3.secret,
  });
  for (const output of [recorder.child.stdout, recorder.child.stderr]) {
    output.on("data", (chunk) => {
      recorder.log += chunk;
      recorderLog += chunk;
      for (const line of String(chunk).split("\n")) {
        const started = /^recorder: (\S+\/) <- /.exec(line);
        if (started) recorder.folders.add(started[1]);
        const finished = /^recorder: (\S+\/) ended$/.exec(line);
        if (finished) recorder.ended.add(finished[1]);
      }
    });
  }
  return recorder;
}

/** The command lines of a process's children. */
function childCommands(pid) {
  const ps = spawnSync("ps", ["-o", "args=", "--ppid", String(pid)], { encoding: "utf8" });
  return ps.stdout.split("\n").filter(Boolean);
}

/**
 * How many seconds ago the media of the source's newest stored segment ended,
 * or null before the first. It reads index.json, then asks after the segments
 * after those it lists, as controld's `liveIndex` does.
 */
async function newestLag(recording) {
  const index = JSON.parse(await get(`${recording}/source/index.json`).catch(() => "{}"));
  let n = (index.segments?.length ?? 0) + 1;
  let newest = index.segments?.at(-1);
  newest = newest && { capture: newest.capture, seconds: seconds(newest) };
  for (; ; n++) {
    const response = await request(`${recording}/source/${String(n).padStart(6, "0")}.m4s`, "HEAD");
    if (response.status === 404) break;
    assert.ok(response.ok, `HEAD segment ${n}: ${response.status}`);
    const meta = (name) => response.headers.get(`x-amz-meta-${name}`);
    newest = {
      capture: meta("capture"),
      seconds: Number(meta("duration")) / Number(meta("timescale")),
    };
  }
  if (!newest) return null;
  return (Date.now() - (Date.parse(newest.capture) + newest.seconds * 1000)) / 1000;
}

/** An object's body, through the S3 API with Signature Version 4. */
async function get(key, binary = false) {
  const response = await request(key, "GET");
  if (response.status === 404 && key === "missing") return "";
  assert.ok(response.ok, `GET ${key}: ${response.status} ${await response.clone().text()}`);
  return binary ? Buffer.from(await response.arrayBuffer()) : response.text();
}

async function request(key, method) {
  const url = new URL(`${s3.endpoint}/${s3.bucket}/${key}`);
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  const date = stamp.slice(0, 8);
  const payload = createHash("sha256").update("").digest("hex");
  const headers = {
    host: url.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": stamp,
  };
  const names = Object.keys(headers).sort();
  const canonical = [
    method,
    url.pathname,
    "",
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    names.join(";"),
    payload,
  ].join("\n");
  const scope = `${date}/${s3.region}/s3/aws4_request`;
  const toSign = [
    "AWS4-HMAC-SHA256",
    stamp,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  let signingKey = `AWS4${s3.secret}`;
  for (const part of [date, s3.region, "s3", "aws4_request"]) {
    signingKey = createHmac("sha256", signingKey).update(part).digest();
  }
  const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
  return fetch(url, {
    method,
    headers: {
      "x-amz-content-sha256": payload,
      "x-amz-date": stamp,
      authorization: `AWS4-HMAC-SHA256 Credential=${s3.keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    },
  });
}

async function until(condition, what, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}\n${recorderLog.slice(-4_000)}`);
    await sleep(200);
  }
}

/** Starts a process in its own group, so `stop` reaches everything it starts. */
function start(command, args, env = {}) {
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  if (!command.includes("recorder.sh")) {
    let log = "";
    const transcoder = command.includes("transcode.sh");
    for (const output of [child.stdout, child.stderr])
      output.on("data", (c) => {
        log = (log + c).slice(-4_000);
        if (transcoder) fetchFailures += String(c).split("transcode fetch failed").length - 1;
      });
    child.on("exit", (code, signal) => {
      if (running.has(child))
        console.error(`${path.basename(command)} exited (${code ?? signal}):\n${log}`);
    });
  }
  running.add(child);
  return child;
}

async function stop(child, signal = "SIGTERM") {
  running.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  // The recorder alone, so that a polite stop reaches it as a deploy's would;
  // anything else with what it started. transcode.sh gives each stream its own
  // process group and stops them on SIGTERM.
  const kill = (target, sig) => {
    try {
      process.kill(target, sig);
    } catch {}
  };
  const alone = signal === "SIGTERM" && child.spawnargs[0].includes("recorder.sh");
  kill(alone ? child.pid : -child.pid, signal);
  if (await Promise.race([exited.then(() => true), sleep(10_000)])) return;
  kill(-child.pid, "SIGKILL");
  await exited;
}

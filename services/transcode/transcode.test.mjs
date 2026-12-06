// How transcode.sh drives `moq`, with a stand-in that only records its arguments.
// ladder.e2e.mjs checks the real ladder.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("transcode.sh", import.meta.url));
let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "transcode-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a source-only stream starts no transcoder", () => {
  const moq = fakeMoq("exit 0");
  const run = spawnSync(script, ["partner.hang:source-only"], { env: moq.env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /partner\.hang is source-only/);
  assert.deepEqual(moq.calls(), []);
});

test("each other stream is transcoded again whenever its transcoder exits", async () => {
  const moq = fakeMoq("exit 0");
  const child = spawn(script, ["a.hang", "partner.hang:source-only"], {
    env: moq.env,
    stdio: "ignore",
  });
  const runs = () => moq.calls().filter((call) => !call.includes("--help"));
  try {
    for (let i = 0; i < 100 && runs().length < 2; i++) await sleep(100);
  } finally {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  assert.ok(runs().length >= 2, `ran ${runs().length} times`);
  for (const call of runs()) {
    assert.equal(
      call,
      "--connect http://127.0.0.1:4480 --connect-websocket-enabled=false " +
        "--broadcast a.hang transcode " +
        "--rung 720:3500000 --rung 480:1500000 --rung 360:800000 --encoder auto",
    );
  }
});

test("with the relay's signing key, each transcoder gets a token for its own stream", async () => {
  const moq = fakeMoq('[[ "$1" == auth ]] && echo signed-token\n[[ -z "${MOQ_CONNECT_TOKEN:-}" ]] || echo "token=$MOQ_CONNECT_TOKEN" >>"${0%/moq}/calls"');
  const child = spawn(script, ["a.hang"], {
    env: { ...moq.env, RELAY_SIGNING_KEY: "/keys/signing.jwk" },
    stdio: "ignore",
  });
  try {
    for (let i = 0; i < 100 && !moq.calls().includes("token=signed-token"); i++) await sleep(100);
  } finally {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  const calls = moq.calls();
  assert.ok(
    calls.includes(
      "auth sign --key /keys/signing.jwk --subscribe a.hang --publish a.hang/transcode.hang --ttl 720h",
    ),
    calls.join("\n"),
  );
  assert.ok(calls.includes("token=signed-token"), calls.join("\n"));
});

test("each stream's starts and failures go to node-exporter's textfile directory", async () => {
  // The transcoder fails; the --help probe before it succeeds.
  const moq = fakeMoq('[[ "$*" == *--help* ]] || exit 3');
  const metrics = join(dir, "textfile");
  mkdirSync(metrics);
  const child = spawn(script, ['we"ird.hang'], {
    env: { ...moq.env, TRANSCODE_METRICS_DIR: metrics },
    stdio: "ignore",
  });
  const file = join(metrics, "switchtv_transcode_we_ird.hang.prom");
  const read = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
  try {
    for (let i = 0; i < 100 && !/failures_total\{[^}]*\} [2-9]/.test(read()); i++) await sleep(100);
    const text = read();
    assert.match(text, /^switchtv_transcode_up\{broadcast="we\\"ird\.hang"\} [01]$/m);
    assert.match(text, /^switchtv_transcode_starts_total\{broadcast="we\\"ird\.hang"\} [2-9]$/m);
    assert.match(text, /^switchtv_transcode_failures_total\{broadcast="we\\"ird\.hang"\} [2-9]$/m);
  } finally {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  assert.deepEqual(readdirSync(metrics), [], "metrics left behind after stopping");
});

test("a moq without transcode is refused", () => {
  const moq = fakeMoq("exit 2");
  const run = spawnSync(script, ["a.hang"], { env: moq.env, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /install-moq\.sh/);
});

test("a stream that is not <name>.hang is refused", () => {
  const moq = fakeMoq("exit 0");
  const run = spawnSync(script, ["a.hang:4481:4482"], { env: moq.env, encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.deepEqual(moq.calls(), []);
});

/** A `moq` that logs each call's arguments and then runs `body`. */
function fakeMoq(body) {
  const bin = join(dir, "moq");
  const log = join(dir, "calls");
  writeFileSync(bin, `#!/usr/bin/env bash\necho "$*" >>"${log}"\n${body}\n`);
  chmodSync(bin, 0o755);
  writeFileSync(log, "");
  return {
    env: { PATH: process.env.PATH, MOQ_BIN: bin },
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

// Spike S8: how many bytes does a recording of one stream take?
// Starts a relay on loopback, three 1080p sources and services/transcode on it,
// then for SECONDS records every rendition as CMAF (`moq export fmp4`, one
// fragment per 1 s group) and each broadcast with `moq export archive`. A fourth
// source is only archived, to see whether the recorder alone makes the rungs.
//
// Usage: node measure.mjs [out-dir]     default .tools/s8
// Environment: SECONDS_TO_RECORD (300), RELAY_PORT (4600).
// Needs .tools/bin/{moq,moq-relay}, ffmpeg and a hardware H.264 encoder.
// `export archive` records nothing on the default protocol versions; to let it,
// set MOQ_CONNECT_VERSION and MOQ_LISTEN_VERSION to moq-lite-07-wip.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { catalog, moq } from "../../services/transcode/subscribe.mjs";
import { archiveSizes, cmafSizes } from "./sizes.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = path.resolve(process.argv[2] ?? `${root}.tools/s8`);
const seconds = Number(process.env.SECONDS_TO_RECORD ?? 300);
const port = process.env.RELAY_PORT ?? "4600";
const relayUrl = `http://127.0.0.1:${port}`;
const running = new Set();

// `noisy` is hard to compress, so every encoder spends its whole target: the
// figure to budget with. `still` is a picture that never changes, from a source
// that pads to 6 Mbps as OBS's CBR does, to see whether the rungs shrink.
const noisy = "testsrc2=size=1920x1080:rate=30,noise=alls=12:allf=t";
const sources = [
  { name: "noisy30", fps: 30, video: noisy },
  { name: "noisy60", fps: 60, video: noisy.replace("rate=30", "rate=60") },
  { name: "still30", fps: 30, video: "smptebars=size=1920x1080:rate=30" },
];
// Nothing but the archive subscribes to this one.
const alone = { name: "alone30", fps: 30, video: noisy };

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => stopAll().then(() => process.exit(1)));
}

try {
  await main();
} finally {
  await stopAll();
}

async function main() {
  start("relay", `${root}.tools/bin/moq-relay`, [`${root}dev/relay.toml`], {
    env: { MOQ_LISTEN: `127.0.0.1:${port}`, MOQ_WEB_HTTP_LISTEN: `127.0.0.1:${port}` },
  });
  for (let i = 0; ; i++) {
    const response = await fetch(`${relayUrl}/certificate.sha256`).catch(() => undefined);
    if (response?.ok) break;
    assert.ok(i < 50, "moq-relay did not start");
    await sleep(200);
  }
  const all = [...sources, alone];
  start(
    "transcode",
    `${root}services/transcode/transcode.sh`,
    all.map((s) => `${s.name}.hang`),
    { env: { RELAY_URL: relayUrl } },
  );
  for (const source of all) publish(source);

  const renditions = [];
  for (const { name } of sources) {
    const own = await listed(`${name}.hang`, 1);
    const ladder = await listed(`${name}.hang/transcode.hang`, 4);
    const [[track, config]] = Object.entries(own.video.renditions);
    renditions.push({ name, label: "source", broadcast: `${name}.hang`, track, config });
    for (const [rung, rungConfig] of Object.entries(ladder.video.renditions)) {
      if (rungConfig.broadcast !== undefined) continue; // the source again
      renditions.push({
        name,
        label: `${rungConfig.codedHeight}p`,
        broadcast: `${name}.hang/transcode.hang`,
        track: rung,
        config: rungConfig,
      });
    }
    renditions.push({ name, label: "audio", broadcast: `${name}.hang` });
  }

  console.log(`load ${os.loadavg().map((n) => n.toFixed(1))}; recording ${seconds} s`);
  const recorders = [];
  for (const r of renditions) {
    r.file = `${out}/${r.name}-${r.label}.mp4`;
    // No rendition of ours is PCM, so asking for it leaves the audio out.
    const select = r.track ? ["--video-name", r.track, "--audio-codec", "pcm"] : ["--video", "off"];
    recorders.push(
      start(
        `${r.name}-${r.label}`,
        moq,
        [
          ...["--connect", relayUrl, "--broadcast", r.broadcast, "export"],
          ...select,
          ...["fmp4", "--max-delay", "10s"],
        ],
        { stdout: r.file },
      ),
    );
  }
  for (const { name } of all) {
    recorders.push(
      start(`archive-${name}`, moq, [
        ...["--connect", relayUrl, "--broadcast", `${name}.hang`, "export", "archive"],
        `file://${out}/archive-${name}`,
      ]),
    );
  }
  await sleep(seconds * 1000);
  console.log(`load ${os.loadavg().map((n) => n.toFixed(1))}; stopping`);
  await Promise.all(recorders.map(stop));

  const results = {
    seconds,
    cmaf: renditions.map((r) => ({
      source: r.name,
      rendition: r.label,
      targetBitrate: r.config?.bitrate,
      codec: r.config?.codec,
      ...cmafSizes(r.file),
    })),
    archive: Object.fromEntries(all.map((s) => [s.name, archiveSizes(`${out}/archive-${s.name}`)])),
  };
  fs.writeFileSync(`${out}/results.json`, `${JSON.stringify(results, null, 2)}\n`);
  console.table(results.cmaf, [
    ...["source", "rendition", "mediaSeconds", "fragments", "samples", "mbps", "gbPer3h"],
    "overheadPercent",
  ]);
  console.log(JSON.stringify(results.archive, null, 2));
}

/** The catalog of a broadcast, once it lists this many video renditions. */
async function listed(broadcast, count) {
  let last;
  for (let i = 0; i < 60; i++) {
    last = await catalog(relayUrl, broadcast, 2_000).catch(() => undefined);
    if (Object.keys(last?.video?.renditions ?? {}).length >= count && last.audio) return last;
    await sleep(500);
  }
  assert.fail(`${broadcast}: no ${count} renditions; last catalog ${JSON.stringify(last)}`);
}

/** A 1080p source as ingest asks streamers to send it: 6 Mbps CBR, 1 s GOPs, no B-frames. */
function publish({ name, fps, video }) {
  const command =
    "ffmpeg -nostdin -hide_banner -loglevel error -re " +
    `-f lavfi -i ${video} -f lavfi -i sine=frequency=440:sample_rate=48000 ` +
    // Without -sc_threshold 0, x264 adds a keyframe every 17 or so noisy frames.
    `-c:v libx264 -preset veryfast -tune zerolatency -g ${fps} -sc_threshold 0 -bf 0 ` +
    "-b:v 6M -maxrate 6M -bufsize 6M -x264-params nal-hrd=cbr -pix_fmt yuv420p -c:a aac -b:a 128k " +
    `-f mpegts -pcr_period 20 - | "${moq}" --connect ${relayUrl} --broadcast ${name}.hang import ts`;
  start(`publish-${name}`, "bash", ["-c", command]);
}

/** Starts a process in its own group, logging to <out>/<label>.log. */
function start(label, command, args, { env = {}, stdout } = {}) {
  const log = fs.openSync(`${out}/${label}.log`, "w");
  const output = stdout ? fs.openSync(stdout, "w") : log;
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    detached: true,
    stdio: ["ignore", output, log],
  });
  fs.closeSync(log);
  if (stdout) fs.closeSync(output);
  running.add(child);
  return child;
}

async function stop(child) {
  running.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  process.kill(-child.pid, "SIGINT");
  const timer = setTimeout(() => process.kill(-child.pid, "SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

// Newest first: recorders and publishers before the transcoder and the relay.
async function stopAll() {
  for (const child of [...running].reverse()) await stop(child);
}

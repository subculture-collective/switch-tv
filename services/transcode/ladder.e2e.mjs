// The ladder end to end: a relay, three live sources and transcode.sh, checked
// as a `moq` CLI subscriber sees it. `make e2e-transcode` builds what it needs.
// It is not part of `make e2e`: the transcoder takes a source build of moq.
//
// It needs a hardware H.264 encoder (VA-API on Kvant): in software, OpenH264
// skips pictures, so rung groups come up short.
//
// Environment: TRANSCODE_PORT, the relay's port (default 4500), and whatever
// transcode.sh reads.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { catalog, groupTimestamps, moq, newestGroup, subscribe } from "./subscribe.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const port = process.env.TRANSCODE_PORT ?? "4500";
const relayUrl = `http://127.0.0.1:${port}`;
const running = new Set();
let transcoderLog = "";
let live;

before(async () => {
  start(`${root}.tools/bin/moq-relay`, [`${root}dev/relay.toml`], {
    MOQ_LISTEN: `127.0.0.1:${port}`,
    MOQ_WEB_HTTP_LISTEN: `127.0.0.1:${port}`,
  });
  for (let i = 0; ; i++) {
    const response = await fetch(`${relayUrl}/certificate.sha256`).catch(() => undefined);
    if (response?.ok) break;
    assert.ok(i < 50, "moq-relay did not start");
    await sleep(200);
  }
  const transcoder = start(
    `${root}services/transcode/transcode.sh`,
    ["live.hang", "full.hang", "partner.hang:source-only"],
    { RELAY_URL: relayUrl },
  );
  for (const stream of [transcoder.stdout, transcoder.stderr]) {
    stream.on("data", (chunk) => (transcoderLog += chunk));
  }
  live = publishPattern("live.hang");
  publishPattern("partner.hang");
  publishFullHd("full.hang");
});

after(() => Promise.all([...running].map(stop)));

for (const [stream, heights] of [
  ["live.hang", [720, 480, 360]],
  ["full.hang", [1080, 720, 480, 360]],
]) {
  test(`${stream} gets ${heights.join("p, ")}p and audio, with aligned 1 s groups`, async () => {
    const renditions = await ladder(stream, heights);
    const subscribers = renditions.map((r) => subscribe(relayUrl, r.broadcast, r.track, 10_000));

    // While every rung is being watched, fetch one whole group from each
    // rendition by its sequence number: group N is the same second everywhere.
    await sleep(6_000);
    const lowest = renditions.at(-1);
    const sequence = (await newestGroup(relayUrl, lowest.broadcast, lowest.track)) - 1;
    const fetched = await Promise.all(
      renditions.map((r) => groupTimestamps(relayUrl, r.broadcast, r.track, sequence)),
    );
    assert.equal(fetched[0].length, 30, `pictures in group ${sequence}`);
    for (const [i, r] of renditions.entries()) {
      assert.deepEqual(fetched[i], fetched[0], `${r.height}p group ${sequence}`);
    }
    const received = await Promise.all(subscribers);

    // Subscribers join and leave at slightly different moments, so compare the
    // whole groups that every one of them saw.
    const groups = received.map(({ frames }) => groupsOf(frames));
    const shared = [...groups[0].keys()].filter((pts) => groups.every((g) => g.has(pts)));
    assert.ok(shared.length >= 5, `only ${shared.length} groups seen by every rendition`);

    for (const [i, r] of renditions.entries()) {
      const label = `${stream} ${r.height}p`;
      for (const [n, pts] of shared.entries()) {
        if (n) assert.equal(pts - shared[n - 1], 1000, `${label}: group spacing`);
        const frames = groups[i].get(pts);
        assert.equal(frames.length, 30, `${label}: frames in the group at ${pts}`);
        // Closed GOP: the group opens with an IDR, and holds no other.
        assert.ok(frames[0].nals.includes(5), `${label}: group at ${pts} starts without an IDR`);
        assert.ok(!frames.slice(1).some((frame) => frame.nals.includes(5)));
      }
      const pictures = pictureTypes(received[i].media);
      assert.ok(pictures.length >= 150, `${label}: ffprobe read ${pictures.length} pictures`);
      assert.deepEqual([...new Set(pictures)].sort(), ["I", "P"], `${label}: picture types`);
    }

    console.log(
      `${stream}: ${renditions.map((r) => `${r.height}p ${r.track}`).join(", ")}\n` +
        `  ${shared.length} groups seen live by all, 30 frames each, 1000 ms apart, ` +
        `keyframes at ${shared.join(" ")} ms\n` +
        `  group ${sequence} starts at ${fetched[0][0]} us in every rendition`,
    );
  });
}

test("a source-only stream is published but not transcoded", async () => {
  assert.equal(Object.keys((await catalog(relayUrl, "partner.hang")).video.renditions).length, 1);
  assert.match(transcoderLog, /partner\.hang is source-only/);
  await assert.rejects(catalog(relayUrl, "partner.hang/transcode.hang", 3_000));
});

test("the ladder comes back when a stream ends and starts again", async () => {
  await stop(live);
  await sleep(2_000);
  publishPattern("live.hang");
  const renditions = await ladder("live.hang", [720, 480, 360]);
  const rung = renditions.at(-1);
  const { frames } = await subscribe(relayUrl, rung.broadcast, rung.track, 4_000);
  assert.ok(frames.length >= 60, `${frames.length} frames from the new ladder`);
});

/** The ladder's video renditions, tallest first, once it lists these heights. */
async function ladder(stream, heights) {
  const derivative = `${stream}/transcode.hang`;
  let listed;
  for (let i = 0; i < 60; i++) {
    listed = await catalog(relayUrl, derivative, 2_000).catch(() => undefined);
    const renditions = Object.entries(listed?.video?.renditions ?? {})
      .map(([track, config]) => ({
        track,
        height: config.codedHeight,
        broadcast: config.broadcast === undefined ? derivative : stream,
      }))
      .sort((a, b) => b.height - a.height);
    if (String(renditions.map((r) => r.height)) === String(heights)) {
      const audio = Object.values(listed.audio.renditions);
      assert.equal(audio.length, 1, "the source's audio");
      assert.notEqual(audio[0].broadcast, undefined, "audio is referred to, not copied");
      return renditions;
    }
    await sleep(500);
  }
  assert.fail(
    `${derivative}: no ladder of ${heights}; last catalog ${JSON.stringify(listed)}\n` +
      transcoderLog.slice(-5_000),
  );
}

/** Whole groups, by the timestamp of the keyframe each starts with. */
function groupsOf(frames) {
  const groups = new Map();
  let current;
  for (const frame of frames) {
    if (frame.nals.includes(5)) {
      current = [];
      groups.set(frame.pts, current);
    }
    current?.push(frame);
  }
  // The last group is cut off when the subscriber stops.
  groups.delete([...groups.keys()].at(-1));
  return groups;
}

function pictureTypes(media) {
  const probe = spawnSync(
    "ffprobe",
    "-v error -select_streams v -show_entries frame=pict_type -of csv=p=0 -".split(" "),
    { input: media, encoding: "utf8", maxBuffer: 1 << 24 },
  );
  // The export is cut off mid-fragment, which ffprobe may report on stderr.
  return probe.stdout
    .split("\n")
    .map((line) => line.replaceAll(",", ""))
    .filter(Boolean);
}

function publishPattern(broadcast) {
  return start(`${root}scripts/publish-test-pattern.sh`, [relayUrl, broadcast], { MOQ_BIN: moq });
}

/** A 1080p30 source as ingest asks streamers to send it: 1 s GOPs, no B-frames. */
function publishFullHd(broadcast) {
  const command =
    "ffmpeg -nostdin -hide_banner -loglevel error -re " +
    "-f lavfi -i testsrc2=size=1920x1080:rate=30 -f lavfi -i sine=sample_rate=48000 " +
    "-c:v libx264 -preset ultrafast -tune zerolatency -g 30 -keyint_min 30 -bf 0 -b:v 6M " +
    `-c:a aac -f mpegts - | "${moq}" --connect ${relayUrl} --broadcast ${broadcast} import ts`;
  return start("bash", ["-c", command]);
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
  running.add(child);
  return child;
}

async function stop(child) {
  running.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  process.kill(-child.pid, "SIGTERM");
  await exited;
}

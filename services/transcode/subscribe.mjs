// What the ladder test and the latency harness read from a broadcast, all
// through the pinned `moq` CLI (scripts/install-moq.sh) as a subscriber.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

export const moq = fileURLToPath(new URL("../../.tools/bin/moq", import.meta.url));

/** The broadcast's hang catalog. Waits for the broadcast, up to `timeout` ms. */
export async function catalog(relayUrl, broadcast, timeout = 10_000) {
  return JSON.parse(await fetchTrack(relayUrl, broadcast, ["catalog.json"], timeout));
}

/**
 * The sequence number of a video track's newest group. That group is usually
 * still open, so the fetch may fail after naming it.
 */
export async function newestGroup(relayUrl, broadcast, track) {
  const { out, errors } = await runFetch(relayUrl, broadcast, ["--json", track], 10_000);
  const [first] = out.toString().split("\n");
  assert.ok(first, `no group of ${broadcast} ${track}: ${errors}`);
  return JSON.parse(first).group;
}

/** The media timestamp in microseconds of each picture in one group of a video track. */
export async function groupTimestamps(relayUrl, broadcast, track, sequence) {
  const args = ["--json", "--group", String(sequence), track];
  const output = await fetchTrack(relayUrl, broadcast, args, 10_000);
  return (
    output
      .toString()
      .trim()
      .split("\n")
      .map((line) => Buffer.from(JSON.parse(line).payload, "base64"))
      // A hang "legacy" frame is its timestamp, a QUIC varint, and the picture.
      // The pinned CLI's importer also ends a group with a bare timestamp, the
      // time the next one starts; the transcoder's rungs have no such frame.
      .filter((frame) => frame.length > varintLength(frame))
      .map(varint)
  );
}

/**
 * Subscribes to one video rendition for `ms` milliseconds. Returns the
 * fragmented MP4 received and, per frame, its media timestamp in milliseconds,
 * the wall-clock time it arrived and its H.264 NAL unit types.
 */
export async function subscribe(relayUrl, broadcast, track, ms) {
  const child = spawn(
    moq,
    [
      ...["--connect", relayUrl, "--broadcast", broadcast, "export", "--video-name", track],
      // No rendition of ours is PCM, so this leaves the audio out.
      ...["--audio-codec", "pcm", "fmp4", "--fragment-duration", "1ms"],
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const chunks = [];
  const frames = [];
  let unread = Buffer.alloc(0);
  let timescale = 0;
  let decodeTime = 0;
  child.stdout.on("data", (chunk) => {
    const at = performance.timeOrigin + performance.now();
    chunks.push(chunk);
    unread = Buffer.concat([unread, chunk]);
    while (unread.length >= 8 && unread.length >= unread.readUInt32BE(0)) {
      const box = unread.subarray(0, unread.readUInt32BE(0));
      unread = unread.subarray(box.length);
      walk(box, (type, body) => {
        if (type === "mdhd") timescale = body.readUInt32BE(body[0] ? 20 : 12);
        if (type === "tfdt") {
          decodeTime = body[0] ? Number(body.readBigUInt64BE(4)) : body.readUInt32BE(4);
        }
        if (type === "mdat") {
          frames.push({ pts: Math.round((decodeTime * 1000) / timescale), at, nals: nals(body) });
        }
      });
    }
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), ms);
  await once(child, "close");
  clearTimeout(timer);
  return { frames, media: Buffer.concat(chunks) };
}

async function fetchTrack(relayUrl, broadcast, args, timeout) {
  const { status, out, errors } = await runFetch(relayUrl, broadcast, args, timeout);
  assert.equal(status, 0, `moq fetch ${broadcast} ${args.join(" ")}: ${errors}`);
  return out;
}

async function runFetch(relayUrl, broadcast, args, timeout) {
  const child = spawn(moq, ["--connect", relayUrl, "--broadcast", broadcast, "fetch", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
  const out = [];
  let errors = "";
  child.stdout.on("data", (chunk) => out.push(chunk));
  child.stderr.on("data", (chunk) => (errors += chunk));
  const [status] = await once(child, "close");
  return { status, out: Buffer.concat(out), errors };
}

/** Calls `visit` with a box and every box inside the containers that lead to the ones above. */
function walk(box, visit) {
  const type = box.toString("latin1", 4, 8);
  const body = box.subarray(8);
  visit(type, body);
  if (!["moov", "trak", "mdia", "moof", "traf"].includes(type)) return;
  for (let at = 0; at < body.length; at += body.readUInt32BE(at)) {
    walk(body.subarray(at, at + body.readUInt32BE(at)), visit);
  }
}

/** NAL unit types in a sample whose units carry 4-byte lengths. */
function nals(sample) {
  const types = [];
  for (let at = 0; at + 4 < sample.length; at += 4 + sample.readUInt32BE(at)) {
    types.push(sample[at + 4] & 0x1f);
  }
  return types;
}

function varintLength(bytes) {
  return 1 << (bytes[0] >> 6);
}

function varint(bytes) {
  let value = BigInt(bytes[0] & 0x3f);
  for (let i = 1; i < varintLength(bytes); i++) value = (value << 8n) | BigInt(bytes[i]);
  return Number(value);
}

// Counts the bytes in what measure.mjs recorded: CMAF files from
// `moq export fmp4`, and the directory `moq export archive` writes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const THREE_HOURS = 3 * 60 * 60;

/**
 * Bytes per second of media in one fragmented MP4: every moof and mdat but the
 * last pair, over the decode time from the first fragment to the last. The init
 * segment (ftyp and moov) is counted apart.
 */
export function cmafSizes(file) {
  const fd = fs.openSync(file, "r");
  const size = fs.fstatSync(fd).size;
  const header = Buffer.alloc(8);
  const fragments = [];
  let initBytes = 0;
  let timescale = 0;
  for (let at = 0; at + 8 <= size; ) {
    fs.readSync(fd, header, 0, 8, at);
    const length = header.readUInt32BE(0);
    const type = header.toString("latin1", 4, 8);
    assert.ok(length >= 8, `${file}: box of ${length} bytes at ${at}`);
    if (at + length > size) break; // cut off by the stop
    if (type === "ftyp" || type === "moov" || type === "moof") {
      const box = Buffer.alloc(length);
      fs.readSync(fd, box, 0, length, at);
      if (type === "moof") {
        const fragment = { bytes: length, media: 0, samples: 0 };
        walk(box, (name, body) => {
          if (name === "tfdt") {
            fragment.time = body[0] ? Number(body.readBigUInt64BE(4)) : body.readUInt32BE(4);
          }
          if (name === "trun") fragment.samples += body.readUInt32BE(4);
        });
        fragments.push(fragment);
      } else {
        initBytes += length;
        walk(box, (name, body) => {
          if (name === "mdhd") timescale = body.readUInt32BE(body[0] ? 20 : 12);
        });
      }
    } else if (type === "mdat") {
      const fragment = fragments.at(-1);
      fragment.bytes += length;
      fragment.media += length - 8;
    }
    at += length;
  }
  fs.closeSync(fd);
  assert.ok(fragments.length > 2 && timescale, `${file}: ${fragments.length} fragments`);
  const whole = fragments.slice(0, -1);
  const duration = (fragments.at(-1).time - fragments[0].time) / timescale;
  const bytes = sum(whole.map((f) => f.bytes));
  const media = sum(whole.map((f) => f.media));
  const bytesPerSecond = bytes / duration;
  return {
    initBytes,
    fragments: whole.length,
    samples: sum(whole.map((f) => f.samples)),
    startSeconds: round(fragments[0].time / timescale, 2),
    mediaSeconds: round(duration, 1),
    bytes,
    mediaBytes: media,
    bytesPerSecond: Math.round(bytesPerSecond),
    mbps: round((bytesPerSecond * 8) / 1e6, 3),
    gbPer3h: round((bytesPerSecond * THREE_HOURS) / 1e9, 3),
    overheadPercent: round((100 * (bytes - media)) / media, 2),
  };
}

/** Objects and bytes under each track directory of a `file://` archive. */
export function archiveSizes(dir) {
  const tracks = {};
  if (!fs.existsSync(dir)) return tracks;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const key = path.relative(dir, entry.parentPath);
    tracks[key] ??= { files: 0, bytes: 0 };
    tracks[key].files += 1;
    tracks[key].bytes += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  }
  return tracks;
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

const sum = (numbers) => numbers.reduce((a, b) => a + b, 0);
const round = (n, places) => Number(n.toFixed(places));

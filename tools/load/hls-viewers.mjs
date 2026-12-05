// Headless LL-HLS viewers for the load test (load.mjs): many in one process.
// Each follows a stream's source rendition and its sound as a low-latency player
// does, with blocking playlist reloads and part downloads, and decodes nothing.
//
// Usage: node hls-viewers.mjs --url <multivariant-playlist> --viewers <n>
//        --ramp-ms <ms> --until-ms <unix-ms>
//
// Prints one tab-separated line per event, as viewer/ does; meter.mjs reads them.
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

/** How far behind the live edge a viewer joins: MediaMTX's hold-back is about three parts. */
const JOIN_PARTS = 3;
/** A blocking reload answers within a part or so; this is a request gone wrong. */
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_MS = 500;

/** The first variant of a multivariant playlist (the source) and its audio, as absolute URLs. */
export function parseMultivariant(playlist, url) {
  const lines = playlist.split("\n").map((line) => line.trim());
  const absolute = (uri) => new URL(uri, url).href;
  const variant = lines.findIndex((line) => line.startsWith("#EXT-X-STREAM-INF:"));
  if (variant < 0) throw new Error("no variant in the multivariant playlist");
  const audio = lines.find((line) => /^#EXT-X-MEDIA:.*TYPE=AUDIO/.test(line));
  const audioUri = audio && /URI="([^"]+)"/.exec(audio)?.[1];
  return { video: absolute(lines[variant + 1]), audio: audioUri && absolute(audioUri) };
}

/**
 * The parts a media playlist lists, oldest first: their segment's sequence number,
 * place in it, URI, capture time by the playlist's dates and length, and whether
 * their segment is complete.
 */
export function parseMedia(playlist) {
  const parts = [];
  let init;
  let msn = 0;
  let index = 0;
  // Where the next part starts, and where its segment did.
  let at;
  let segmentAt;
  for (const line of playlist.split("\n").map((l) => l.trim())) {
    const value = line.slice(line.indexOf(":") + 1);
    const attribute = (name) => new RegExp(`[:,]${name}=("([^"]*)"|[^,]*)`).exec(line);
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      msn = Number(value);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      init = attribute("URI")?.[2];
    } else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      at = segmentAt = Date.parse(value);
    } else if (line.startsWith("#EXT-X-PART:")) {
      const duration = Number(attribute("DURATION")?.[1]) * 1000;
      const uri = attribute("URI")?.[2];
      if (uri && !attribute("GAP")) {
        parts.push({ msn, index, uri, capture: at, duration, complete: false });
      }
      at += duration;
      index++;
    } else if (line.startsWith("#EXTINF:")) {
      segmentAt += Number.parseFloat(value) * 1000;
      at = segmentAt;
    } else if (line && !line.startsWith("#")) {
      // The segment's own URI ends it.
      for (const part of parts) if (part.msn === msn) part.complete = true;
      msn++;
      index = 0;
    }
  }
  return { init, parts };
}

/** The parts to download after `last`, and the blocking reload that waits for the one after. */
export function nextParts(parts, last) {
  const fresh = last
    ? parts.filter((p) => p.msn > last.msn || (p.msn === last.msn && p.index > last.index))
    : parts.slice(-JOIN_PARTS);
  const newest = fresh.at(-1) ?? last;
  if (!newest) return { fresh, last };
  const complete = parts.some((p) => p.msn === newest.msn && p.complete);
  const reload = complete
    ? `_HLS_msn=${newest.msn + 1}&_HLS_part=0`
    : `_HLS_msn=${newest.msn}&_HLS_part=${newest.index + 1}`;
  return { fresh, last: newest, reload };
}

async function get(url, until) {
  const left = Math.max(1, until - Date.now());
  const signal = AbortSignal.timeout(Math.min(left, REQUEST_TIMEOUT_MS));
  const response = await fetch(url, { signal });
  const body = Buffer.from(await response.arrayBuffer());
  // The path only: which stream and file, not the packager's secrets.
  if (!response.ok) throw new Error(`${response.status} from ${new URL(url).pathname}`);
  return body;
}

/** Follows one media playlist until `until`, calling `onPart` as each part arrives. */
async function follow(url, until, onPart, onError) {
  let last;
  let reload;
  let initialized = false;
  while (Date.now() < until) {
    try {
      const playlist = new URL(url);
      if (reload) playlist.search = reload;
      const media = parseMedia((await get(playlist, until)).toString());
      if (!initialized && media.init) {
        await get(new URL(media.init, url), until);
        initialized = true;
      }
      const next = nextParts(media.parts, last);
      for (const part of next.fresh) {
        await get(new URL(part.uri, url), until);
        onPart(part, Date.now());
      }
      ({ last, reload } = next);
      // Nothing new: the playlist is not waiting for the part we asked for.
      if (next.fresh.length === 0) await sleep(100);
    } catch (error) {
      if (Date.now() >= until) return;
      onError(error.cause?.code ? `${error.message}: ${error.cause.code}` : error.message);
      reload = undefined;
      await sleep(RETRY_MS);
    }
  }
}

async function watch(url, viewer, until, print) {
  const report = (message) =>
    print(`error\t${viewer}\t${Date.now()}\t${message.replace(/[\t\n]/g, " ")}`);
  let master;
  while (!master) {
    if (Date.now() >= until) return;
    try {
      master = parseMultivariant((await get(url, until)).toString(), url);
    } catch (error) {
      report(error.message);
      await sleep(RETRY_MS);
    }
  }
  const media = (part, arrival) =>
    print(`media\t${viewer}\t${part.capture}\t${part.duration}\t${arrival}`);
  await Promise.all([
    follow(master.video, until, media, report),
    master.audio &&
      follow(
        master.audio,
        until,
        () => {},
        (message) => report(`audio: ${message}`),
      ),
  ]);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      viewers: { type: "string" },
      "ramp-ms": { type: "string" },
      "until-ms": { type: "string" },
    },
  });
  const count = Number(values.viewers);
  const ramp = Number(values["ramp-ms"]);
  const until = Number(values["until-ms"]);
  const print = (line) => process.stdout.write(`${line}\n`);
  await Promise.all(
    Array.from({ length: count }, async (_, viewer) => {
      await sleep((ramp * viewer) / count);
      print(`start\t${viewer}\t${Date.now()}`);
      await watch(values.url, viewer, until, print);
    }),
  );
}

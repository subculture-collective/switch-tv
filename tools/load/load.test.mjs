import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readBarcode } from "../../web/e2e/burned.ts";
import { nextParts, parseMedia, parseMultivariant } from "./hls-viewers.mjs";
import { browserViewer, HeadlessViewer, Histogram, markdown, summarize } from "./meter.mjs";
import { PER_PROCESS, plan } from "./plan.mjs";

const viewer = (latency = new Histogram()) => {
  const v = new HeadlessViewer({ bufferMs: 300, from: 10_000, until: 20_000, latency });
  v.start(1_000);
  return v;
};

/** Gives `v` a frame every 100 ms of capture time, each `behind(capture)` ms later. */
function feed(v, from, to, behind = () => 50) {
  for (let capture = from; capture < to; capture += 100) {
    v.media(capture, 100, capture + behind(capture));
  }
}

test("a row of the barcode reads back, and a smeared one does not", () => {
  const value = 0x5a1234;
  const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
  const word = (value | (check << 24)) >>> 0;
  const row = (x) => ((word >>> Math.floor((x * 32) / 1280)) & 1 ? 235 : 16);
  assert.equal(readBarcode(row, 1280), value);
  assert.equal(
    readBarcode(() => 128, 1280),
    undefined,
  );
});

test("quantiles are the smallest sample that enough do not exceed", () => {
  const histogram = new Histogram();
  assert.equal(histogram.quantile(0.5), undefined);
  for (let ms = 100; ms >= 1; ms--) histogram.add(ms);
  assert.deepEqual(
    [0.5, 0.95, 1].map((q) => histogram.quantile(q)),
    [50, 95, 100],
  );
});

test("media that keeps arriving in time is no stall, and only the window is measured", () => {
  const latency = new Histogram();
  const v = viewer(latency);
  // Starts well before the window, with a late catch-up the window does not see.
  feed(v, 2_000, 20_000, (capture) => (capture < 3_000 ? 900 : 50));
  const result = v.finish();
  assert.equal(result.started, true);
  assert.equal(result.startupMs, 1_900);
  assert.equal(result.stalls, 0);
  assert.equal(result.watchedMs, 10_000);
  assert.deepEqual([latency.quantile(0.5), latency.quantile(1)], [50, 50]);
});

test("media later than the buffer allows is one stall, until the buffer refills", () => {
  const v = viewer();
  // From 15 s on everything is half a second later: 200 ms past a 300 ms buffer.
  feed(v, 10_000, 20_000, (capture) => (capture < 15_000 ? 50 : 550));
  const result = v.finish();
  assert.equal(result.stalls, 1);
  assert.equal(result.stalledMs, 200 + 300);
});

test("media that stops coming stalls the viewer for the rest of the window", () => {
  const v = viewer();
  feed(v, 10_000, 14_000);
  const result = v.finish();
  assert.equal(result.stalls, 1);
  // The media ends at 14 000 of capture time and plays out 350 ms later.
  assert.equal(result.stalledMs, 20_000 - 14_350);
});

test("a hole in capture time is skipped media", () => {
  const v = viewer();
  feed(v, 10_000, 13_000);
  feed(v, 14_000, 20_000);
  const result = v.finish();
  assert.equal(result.skippedMs, 1_000);
  assert.equal(result.stalls, 0);
});

test("a viewer without media never started, and one that only had it early stalled", () => {
  const silent = viewer();
  silent.error("failed to connect");
  assert.deepEqual(
    [silent.finish().started, silent.finish().errors],
    [false, ["failed to connect"]],
  );
  const early = viewer();
  feed(early, 2_000, 3_000);
  const result = early.finish();
  assert.deepEqual([result.started, result.stalls, result.stalledMs], [true, 1, 10_000]);
});

test("a browser stalls while its picture stands still", () => {
  const latency = new Histogram();
  const shown = [10_100, 10_200, 11_700, 11_800].map((at) => [at, 120]);
  const result = browserViewer(
    { openedAt: 1_000, firstAt: 2_500, shown, errors: [] },
    { from: 10_000, until: 12_000, latency },
  );
  assert.deepEqual([result.stalls, result.stalledMs, result.startupMs], [1, 1_500, 1_500]);
  assert.equal(latency.size, 4);
  const blank = browserViewer(
    { openedAt: 1_000, shown: [], errors: ["x"] },
    { from: 10_000, until: 12_000, latency },
  );
  assert.equal(blank.started, false);
});

test("a tier sums its viewers and groups their errors", () => {
  const latency = new Histogram();
  const good = viewer(latency);
  feed(good, 10_000, 20_000);
  const bad = viewer(latency);
  bad.error("503 for http://127.0.0.1:1/a");
  bad.error("503 for http://127.0.0.1:1/b");
  const tier = summarize("MoQ headless", 2, [good.finish(), bad.finish()], latency);
  assert.deepEqual([tier.asked, tier.started, tier.erroredViewers], [2, 1, 1]);
  assert.deepEqual(tier.errors, [{ message: "503 for <url>", count: 2 }]);
  assert.equal(tier.stalledShare, 0);
  const text = markdown({
    run: {
      bufferMs: { moq: 300, hls: 1000 },
      clockOffsetMs: [{ stream: "load-1.hang", atStart: 40, atEnd: 41 }],
      host: {},
    },
    tiers: [tier],
    failures: ["MoQ headless: 1 viewers never got media"],
  });
  assert.match(text, /\| MoQ headless \| 1\/2 \| 50 \| 50 \|/);
  assert.match(text, /load-1\.hang 40 ms before the run, 41 ms after/);
  assert.match(text, /The run failed/);
});

test("with a control plane, the report counts the MoQ players that fell back", () => {
  const run = { bufferMs: { moq: 300, hls: 1000 }, host: {}, control: "http://127.0.0.1:1" };
  const browserTiers = [
    { tier: "moq", changes: [{ tier: "live", reason: "start" }] },
    {
      tier: "moq",
      changes: [
        { tier: "live", reason: "start" },
        { tier: "fallback", reason: "stalls" },
      ],
    },
    { tier: "hls", changes: [] },
  ];
  const text = markdown({ run, tiers: [], browserTiers, failures: [] });
  assert.match(text, /1 of 2 fell back\. Tier changes: live \(start\) 2, fallback \(stalls\) 1\./);
  assert.doesNotMatch(
    markdown({ run: { ...run, control: undefined }, tiers: [], failures: [] }),
    /Fallback/,
  );
});

const media = `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-PART-INF:PART-TARGET=0.33333
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-MAP:URI="init.mp4"
#EXT-X-PROGRAM-DATE-TIME:2026-12-05T10:00:00.000Z
#EXT-X-PART:DURATION=0.50000,URI="a.mp4",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.50000,URI="b.mp4"
#EXTINF:1.00000,
seg7.mp4
#EXT-X-PART:DURATION=0.50000,URI="c.mp4",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="d.mp4"
`;

test("a media playlist lists parts, dated across segments", () => {
  const { init, parts } = parseMedia(media);
  assert.equal(init, "init.mp4");
  const start = Date.parse("2026-12-05T10:00:00.000Z");
  assert.deepEqual(
    parts.map((p) => [p.uri, p.msn, p.index, p.capture - start, p.complete]),
    [
      ["a.mp4", 7, 0, 0, true],
      ["b.mp4", 7, 1, 500, true],
      ["c.mp4", 8, 0, 1000, false],
    ],
  );
});

test("a viewer joins near the live edge and asks for the part after the newest", () => {
  const { parts } = parseMedia(media);
  const joined = nextParts(parts, undefined);
  assert.equal(joined.fresh.length, 3);
  assert.equal(joined.reload, "_HLS_msn=8&_HLS_part=1");
  assert.deepEqual(nextParts(parts, joined.last).fresh, []);
  const behind = nextParts(parts.slice(0, 2), parts[0]);
  assert.deepEqual(
    behind.fresh.map((p) => p.uri),
    ["b.mp4"],
  );
  assert.equal(behind.reload, "_HLS_msn=8&_HLS_part=0");
});

test("a multivariant playlist gives the source and the sound", () => {
  const playlist = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"
360p/index.m3u8
`;
  assert.deepEqual(parseMultivariant(playlist, "http://h/s.hang/index.m3u8"), {
    video: "http://h/s.hang/720p/index.m3u8",
    audio: "http://h/s.hang/audio/index.m3u8",
  });
});

test("viewers are split over tiers, streams and processes", () => {
  const { processes, views, moqViewers, hlsViewers } = plan({
    streams: 2,
    viewers: 451,
    hlsShare: 0.5,
    browsers: 3,
  });
  assert.deepEqual([moqViewers, hlsViewers], [225, 226]);
  for (const [tier, total] of [
    ["moq", 225],
    ["hls", 226],
  ]) {
    const own = processes.filter((p) => p.tier === tier);
    assert.equal(
      own.reduce((sum, p) => sum + p.viewers, 0),
      total,
    );
    assert.ok(own.every((p) => p.viewers <= PER_PROCESS));
  }
  assert.deepEqual(
    views.map((v) => `${v.tier} ${v.stream}`),
    ["moq", "hls"].flatMap((t) => [1, 2, 1].map((i) => `${t} load-${i}.hang`)),
  );
});

test("the viewer builds against the relay's moq-dev revision", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const rev = /^rev=([0-9a-f]{40})$/m.exec(read("../../scripts/install-moq.sh"))[1];
  const pinned = [...read("viewer/Cargo.toml").matchAll(/rev = "([0-9a-f]+)"/g)].map((m) => m[1]);
  assert.equal(pinned.length, 4);
  assert.deepEqual(new Set(pinned), new Set([rev]));
});

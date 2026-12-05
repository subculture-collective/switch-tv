import assert from "node:assert/strict";
import { test } from "node:test";
import { exposition, GAP_MS, read, Tier } from "./probe.mjs";

test("a stream that keeps coming is playing, with no time down", () => {
  const tier = new Tier(0);
  assert.equal(tier.playing(0), false);
  for (let at = 100; at <= 10_000; at += 100) tier.media(80, at);
  assert.equal(tier.playing(10_000), true);
  assert.equal(tier.downMs(10_000), 0);
});

test("time down is each gap past the allowance, counted while it lasts and after", () => {
  const tier = new Tier(0);
  tier.media(80, 1_000);
  assert.equal(tier.playing(1_000 + GAP_MS), true);
  assert.equal(tier.playing(1_001 + GAP_MS), false);
  assert.equal(tier.downMs(1_000 + GAP_MS + 5_000), 5_000);
  tier.media(80, 1_000 + GAP_MS + 7_000);
  assert.equal(tier.playing(1_000 + GAP_MS + 7_000), true);
  assert.equal(tier.downMs(1_000 + GAP_MS + 7_000), 7_000);
  assert.equal(tier.downMs(1_000 + GAP_MS + 8_000), 7_000);
});

test("a stream that never starts is down from the probe's start", () => {
  assert.equal(new Tier(500).downMs(500 + GAP_MS + 60_000), 60_000);
});

test("viewer lines become latency readings and errors", () => {
  const tier = new Tier(0);
  assert.equal(read(tier, "start\t0\t1000", 1), undefined);
  read(tier, "media\t0\t1000.5\t0\t1400.5", 2);
  read(tier, "media\t0\t2000\t333\t4500", 3);
  // A capture clock ahead of the picture reads as no delay, not as less than none.
  read(tier, "media\t0\t4000\t0\t3990", 3);
  // A part with no date still plays.
  read(tier, "media\t0\tundefined\t333\t4600", 4);
  assert.equal(read(tier, "error\t0\t5000\tbroadcast not found", 5), "broadcast not found");
  assert.deepEqual([tier.count, tier.sum, tier.errors], [3, 2.9, 1]);
});

test("metrics are cumulative histograms and counters per tier", () => {
  const live = new Tier(0);
  live.media(80, 1_000);
  live.media(700, 1_100);
  const text = exposition({ live, fallback: new Tier(0) }, 1_100);
  for (const line of [
    'switchtv_probe_up{tier="live"} 1',
    'switchtv_probe_up{tier="fallback"} 0',
    'switchtv_probe_down_seconds_total{tier="live"} 0',
    'switchtv_probe_latency_seconds_bucket{tier="live",le="0.1"} 1',
    'switchtv_probe_latency_seconds_bucket{tier="live",le="0.5"} 1',
    'switchtv_probe_latency_seconds_bucket{tier="live",le="0.75"} 2',
    'switchtv_probe_latency_seconds_bucket{tier="live",le="+Inf"} 2',
    'switchtv_probe_latency_seconds_count{tier="live"} 2',
    "# TYPE switchtv_probe_latency_seconds histogram",
  ]) {
    assert.ok(text.split("\n").includes(line), line);
  }
});

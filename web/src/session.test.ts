import assert from "node:assert/strict";
import { test } from "node:test";
import { grantFrom } from "./session.ts";

test("puts the token on the relay URL and keeps its lifetime", () => {
  const grant = grantFrom({
    broadcast: "a.hang",
    relay_url: "https://relay.example",
    token: "x.y.z",
    expires_at: "2026-12-05T00:05:00Z",
    expires_in: 300,
  });
  assert.deepEqual(grant, { url: "https://relay.example/?jwt=x.y.z", ttlMs: 300_000 });
});

test("passes on the LL-HLS playlist", () => {
  const grant = grantFrom({
    broadcast: "a.hang",
    relay_url: "https://relay.example",
    token: "x.y.z",
    expires_at: "2026-12-05T00:05:00Z",
    expires_in: 300,
    hls_url: "https://hls.example/a.hang/index.m3u8",
  });
  assert.equal(grant.hlsUrl, "https://hls.example/a.hang/index.m3u8");
});

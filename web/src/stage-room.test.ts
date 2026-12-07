import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Track } from "livekit-client";
import { api, caption, type StageTile, type Who, withoutTrack, withTrack } from "./stage-room.ts";

const track = (kind: "video" | "audio") => ({ kind }) as unknown as Track;
const who = (identity: string, role?: string, name?: string): Who => ({
  identity,
  name,
  attributes: role ? { role } : {},
});

test("a tile is named after the person, their role and whether it is you", () => {
  const tile = (extra: Partial<StageTile>): StageTile => ({
    identity: "id-1",
    name: "ann",
    role: "",
    local: false,
    ...extra,
  });
  assert.equal(caption(tile({})), "ann");
  assert.equal(caption(tile({ role: "guest" })), "ann (guest)");
  assert.equal(caption(tile({ role: "streamer", local: true })), "ann (streamer), you");
});

test("a tile is made on a participant's first track and takes the rest", () => {
  const video = track("video");
  const audio = track("audio");
  let tiles = withTrack([], video, who("a", "guest", "Ann"), false);
  assert.deepEqual(tiles, [{ identity: "a", name: "Ann", role: "guest", local: false, video }]);
  tiles = withTrack(tiles, audio, who("a", "guest", "Ann"), false);
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0]?.audio, audio);
  assert.equal(tiles[0]?.video, video);
});

test("a participant without a name shows their identity", () => {
  const [tile] = withTrack([], track("video"), who("anon-7"), false);
  assert.equal(tile?.name, "anon-7");
});

test("your own microphone makes a tile but is never played back", () => {
  const tiles = withTrack([], track("audio"), who("me", "streamer", "Me"), true);
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0]?.audio, undefined);
  assert.equal(tiles[0]?.local, true);
});

test("a track taken away leaves its tile", () => {
  const video = track("video");
  const audio = track("audio");
  const tiles = withTrack(withTrack([], video, who("a"), false), audio, who("a"), false);
  const left = withoutTrack(tiles, audio);
  assert.equal(left.length, 1);
  assert.equal(left[0]?.audio, undefined);
  assert.equal(left[0]?.video, video);
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("api returns the reply, or throws the server's message", async () => {
  globalThis.fetch = (async () => Response.json({ room: "r" })) as typeof fetch;
  assert.deepEqual(await api("POST", "/x"), { room: "r" });
  globalThis.fetch = (async () =>
    Response.json(
      { error: "this invite is unknown, revoked or expired" },
      { status: 403 },
    )) as typeof fetch;
  await assert.rejects(api("POST", "/x", {}), /this invite is unknown, revoked or expired/);
  globalThis.fetch = (async () =>
    new Response("nope", { status: 502, statusText: "Bad Gateway" })) as typeof fetch;
  await assert.rejects(api("GET", "/x"), /502 Bad Gateway/);
});

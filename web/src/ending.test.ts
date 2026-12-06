import assert from "node:assert/strict";
import { test } from "node:test";
import { endAtLastFragments, type Player } from "./ending.ts";

const events = { FRAG_BUFFERED: "hlsFragBuffered", BUFFER_EOS: "hlsBufferEos" } as const;

/** A player and element at `at` s with `ranges` buffered; returns how often it ended. */
function setup(at: number, ranges: [number, number][]) {
  let buffered: (frag: Record<string, unknown>) => void = () => {};
  let waiting: () => void = () => {};
  const ended: unknown[] = [];
  const hls = {
    on: (_event: string, listener: (e: unknown, data: { frag: unknown }) => void) => {
      buffered = (frag) => listener(undefined, { frag });
    },
    trigger: (_event: string, data: unknown) => ended.push(data),
  } as unknown as Player;
  const video = {
    currentTime: at,
    buffered: {
      length: ranges.length,
      start: (i: number) => ranges[i][0],
      end: (i: number) => ranges[i][1],
    },
    addEventListener: (_type: string, listener: () => void) => {
      waiting = listener;
    },
  } as unknown as HTMLMediaElement;
  endAtLastFragments(hls, events as never, video);
  return { buffered, waiting, ended };
}

// The clip of #132: a 31 s picture and its audio, from 0.088 s earlier to 31.059 s.
const lastVideo = { type: "main", start: 29, end: 31, endList: true };
const lastAudio = { type: "audio", start: 29.459, end: 31.059, endList: true };

test("a player waiting in the last fragment of both tracks ends the stream", () => {
  const { buffered, waiting, ended } = setup(30.9, [
    [0, 1],
    [29.459, 31],
  ]);
  buffered({ type: "main", start: 0, end: 1 });
  buffered(lastVideo);
  waiting();
  assert.deepEqual(ended, [], "audio is not buffered to its end yet");
  buffered(lastAudio);
  waiting();
  assert.deepEqual(ended, [{ type: null }]);
});

test("a player waiting before the last fragments, or past a hole, does not end the stream", () => {
  for (const [at, ranges] of [
    [20, [[0, 31]]],
    [29.6, [[29.459, 30]]],
    [30.9, [[0, 9]]],
  ] as [number, [number, number][]][]) {
    const { buffered, waiting, ended } = setup(at, ranges);
    buffered(lastVideo);
    buffered(lastAudio);
    waiting();
    assert.deepEqual(ended, [], `at ${at} with ${JSON.stringify(ranges)}`);
  }
});

test("a player without an alternate audio track is left to hls.js", () => {
  const { buffered, waiting, ended } = setup(30.9, [[29, 31]]);
  buffered(lastVideo);
  waiting();
  assert.deepEqual(ended, []);
});

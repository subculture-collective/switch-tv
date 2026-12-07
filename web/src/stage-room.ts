// What the Stage page holds apart from React: the control plane's calls (control/README.md#stage),
// and the tiles of the people on stage, kept as plain data so a track can be added to or taken
// from one without touching a video element. The page is components/Stage.tsx.

import type { Track } from "livekit-client";

/** What the control plane hands a guest or the streamer to join a LiveKit room. */
export interface Join {
  room: string;
  url: string;
  token: string;
  identity: string;
}

/** Calls the API and returns the JSON reply, or throws the server's message. */
export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  init: { signal?: AbortSignal } = {},
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const reply = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reply.error ?? `${response.status} ${response.statusText}`);
  return reply as T;
}

/** The part of a LiveKit participant a tile reads. */
export interface Who {
  identity: string;
  name?: string;
  attributes: Readonly<Record<string, string>>;
}

export interface StageTile {
  identity: string;
  /** The participant's name, or their identity when they have none. */
  name: string;
  /** "streamer" or "guest"; empty when LiveKit has not told us. */
  role: string;
  local: boolean;
  video?: Track;
  /** A remote participant's microphone. Your own is never played back. */
  audio?: Track;
}

/** The words under a tile: the name, the role in brackets, and ", you" for your own. */
export function caption({ name, role, local }: StageTile): string {
  return `${name}${role ? ` (${role})` : ""}${local ? ", you" : ""}`;
}

/** The tiles with this participant's track in theirs; their tile is made on first use. */
export function withTrack(tiles: StageTile[], track: Track, who: Who, local: boolean): StageTile[] {
  const found = tiles.find((tile) => tile.identity === who.identity);
  const tile: StageTile = found ?? {
    identity: who.identity,
    name: who.name || who.identity,
    role: who.attributes.role ?? "",
    local,
  };
  let next = tile;
  if (track.kind === "video") next = { ...tile, video: track };
  else if (!local) next = { ...tile, audio: track };
  return found ? tiles.map((other) => (other === found ? next : other)) : [...tiles, next];
}

/** The tiles without this track; its participant's tile stays. */
export function withoutTrack(tiles: StageTile[], track: Track): StageTile[] {
  return tiles.map((tile) => ({
    ...tile,
    video: tile.video === track ? undefined : tile.video,
    audio: tile.audio === track ? undefined : tile.audio,
  }));
}

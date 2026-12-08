// A stream's finished broadcasts, listed on its channel page's videos tab from controld's /api/vods.
import type { VideoSort } from "./channel.ts";

export interface Recording {
  id: string;
  /** Capture time of the first stored frame; null without a clock. */
  started_at: string | null;
  duration_ms: number;
  playlist: string;
  live?: boolean;
  /** How many times the finished recording was played; absent from an older server. */
  views?: number;
  /** The channel's title and category when the server first listed or played the recording. */
  title?: string;
  category?: string;
}

/** The recordings newest first, or most played first with the newest first among equals. */
export function sortRecordings(recordings: Recording[], sort: VideoSort): Recording[] {
  const newest = (a: Recording, b: Recording) =>
    (Date.parse(b.started_at ?? "") || 0) - (Date.parse(a.started_at ?? "") || 0) ||
    b.id.localeCompare(a.id);
  const views = (r: Recording) => r.views ?? 0;
  return [...recordings].sort(
    sort === "popular" ? (a, b) => views(b) - views(a) || newest(a, b) : newest,
  );
}

/** "1 view" or "12 views". */
export function formatViews(count: number): string {
  return `${count} ${count === 1 ? "view" : "views"}`;
}

/** Writes a duration as H:MM:SS, or M:SS under an hour. */
export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** The page that plays a recording. */
export function vodPage(broadcast: string, recording: string, startSeconds = 0): string {
  const params = new URLSearchParams({ broadcast, recording });
  if (startSeconds > 0) params.set("t", String(Math.floor(startSeconds)));
  return `/?${params}`;
}

/**
 * The stream's finished recordings, newest first; undefined if the server keeps none. With
 * `live`, the recording of a broadcast still in progress comes first, marked `live`.
 */
export async function pastBroadcasts(
  broadcast: string,
  { live = false }: { live?: boolean } = {},
): Promise<Recording[] | undefined> {
  const query = new URLSearchParams({ broadcast, ...(live && { live: "1" }) });
  const response = await fetch(`/api/vods?${query}`);
  if (response.status === 503 || response.status === 404) return undefined;
  if (!response.ok) throw new Error(`past broadcasts: ${response.status}`);
  return (await response.json()).recordings;
}

/** The growing recording of a broadcast that is still live. */
export async function liveBroadcastRecording(broadcast: string): Promise<Recording | undefined> {
  const response = await fetch(`/api/vods?${new URLSearchParams({ broadcast, live: "1" })}`);
  if (response.status === 503 || response.status === 404) return undefined;
  if (!response.ok) throw new Error(`live recording: ${response.status}`);
  const { recordings } = (await response.json()) as { recordings: Recording[] };
  return recordings.find((recording) => recording.live);
}

// A stream's finished broadcasts, listed on its watch page from controld's /api/vods.

export interface Recording {
  id: string;
  /** Capture time of the first stored frame; null without a clock. */
  started_at: string | null;
  duration_ms: number;
  playlist: string;
}

/** Writes a duration as H:MM:SS, or M:SS under an hour. */
export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** The page that plays a recording. */
export function vodPage(broadcast: string, recording: string): string {
  return `/vod.html?${new URLSearchParams({ broadcast, recording })}`;
}

/** The stream's finished recordings, newest first; undefined if the server keeps none. */
export async function pastBroadcasts(broadcast: string): Promise<Recording[] | undefined> {
  const response = await fetch(`/api/vods?${new URLSearchParams({ broadcast })}`);
  if (response.status === 503 || response.status === 404) return undefined;
  if (!response.ok) throw new Error(`past broadcasts: ${response.status}`);
  return (await response.json()).recordings;
}

/** Fills `list` with links to the stream's past broadcasts, and shows `section` if any. */
export async function showPastBroadcasts(
  section: HTMLElement,
  list: HTMLUListElement,
  broadcast: string,
): Promise<void> {
  const recordings = await pastBroadcasts(broadcast).catch(() => undefined);
  if (!recordings) return;
  section.hidden = false;
  if (recordings.length === 0) {
    const empty = document.createElement("li");
    empty.textContent = "None yet";
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(
    ...recordings.map((recording) => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = vodPage(broadcast, recording.id);
      link.textContent = recording.started_at
        ? new Date(recording.started_at).toLocaleString()
        : recording.id;
      const duration = document.createElement("span");
      duration.className = "duration";
      duration.textContent = formatDuration(recording.duration_ms);
      item.append(link, " · ", duration);
      return item;
    }),
  );
}

// Clips: up to 60 s of a recording, or the last 30 s of a live stream, that a signed-in viewer
// marks. controld keeps them (control/README.md#clips); each has its own page, clip.html.

export interface Clip {
  id: string;
  broadcast: string;
  recording: string;
  /** The display name of the viewer who made it. */
  by: string;
  /** Capture time of its first frame; null without a clock. */
  started_at: string | null;
  duration_ms: number;
  created_at: string;
  playlist: string;
  page: string;
  /** How many times its page was opened. */
  views: number;
  category?: string;
}

/** The longest clip of a recording, and of a live stream. */
export const MAX_CLIP_MS = 60_000;
export const MAX_LIVE_CLIP_MS = 30_000;

export type ClipRequest =
  | { broadcast: string; recording: string; start_ms: number; duration_ms: number }
  /** Live: the clip ends at the frame captured at `at_ms`, or at the newest stored one. */
  | { broadcast: string; duration_ms: number; at_ms?: number };

/** Whether someone is signed in, who may make clips. */
export async function signedIn(): Promise<boolean> {
  return (await fetch("/api/me").catch(() => undefined))?.ok ?? false;
}

/** Makes a clip; throws with controld's reason if it refuses. */
export async function createClip(request: ClipRequest): Promise<Clip> {
  const response = await fetch("/api/clips", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `clip: ${response.status}`);
  return body;
}

/** Shows a link to a new clip in `output`, or why it failed. */
export function showClip(output: HTMLElement, made: Promise<Clip>): Promise<void> {
  output.textContent = "clipping…";
  return made.then(
    (clip) => {
      const link = document.createElement("a");
      link.id = "clip-link";
      link.href = clip.page;
      link.textContent = new URL(clip.page, location.href).href;
      output.replaceChildren("Clip: ", link);
    },
    (error: Error) => {
      output.textContent = `cannot clip: ${error.message}`;
    },
  );
}

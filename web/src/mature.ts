// The confirmation before a stream the streamer marked mature plays (#263). The choice lasts for
// the browser session, per channel.

const key = (channel: string) => `zaal-mature-ok:${channel}`;

/** Where the viewer's mature-content preference (#264) will plug in: true skips the question. */
export function allowsMature(): boolean {
  return false;
}

/** True when the viewer has already confirmed this channel in this session. */
export function matureConfirmed(
  channel: string,
  storage: Pick<Storage, "getItem"> = sessionStorage,
): boolean {
  try {
    return storage.getItem(key(channel)) === "1";
  } catch {
    return false;
  }
}

/** Remembers the confirmation; where storage is missing it lasts for the page only. */
export function confirmMature(
  channel: string,
  storage: Pick<Storage, "setItem"> = sessionStorage,
): void {
  try {
    storage.setItem(key(channel), "1");
  } catch {
    // Kept for this page only.
  }
}

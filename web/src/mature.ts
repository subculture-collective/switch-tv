// The confirmation before a stream the streamer marked mature plays (#263). The choice lasts for
// the browser session, per channel.

import { getMature } from "./preferences.ts";

const key = (channel: string) => `zaal-mature-ok:${channel}`;

/** True when the viewer's preference (#264) is to play mature streams without asking. */
export function allowsMature(storage?: Pick<Storage, "getItem">): boolean {
  return getMature(storage) === "show";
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

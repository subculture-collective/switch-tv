// The emoji and emotes a viewer picked last, for the picker's "Recent" row. Kept in
// localStorage, so they stay across visits and channels. No DOM beyond the storage, so it runs
// under `node --test`.
import type { Store } from "./drafts.ts";

/** How many picks are kept. */
export const RECENT_SIZE = 24;

/** An emoji (`value` is the character) or a channel emote (`value` is its code). */
export interface Pick {
  kind: "emoji" | "emote";
  value: string;
}

const KEY = "zaal-chat-recent";

/** The picks, newest first. */
export function loadRecent(store: Store | undefined): Pick[] {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is Pick =>
          (item?.kind === "emoji" || item?.kind === "emote") && typeof item.value === "string",
      )
      .slice(0, RECENT_SIZE);
  } catch {
    return [];
  }
}

/** Puts `pick` first, once, and keeps the newest RECENT_SIZE. */
export function rememberPick(store: Store | undefined, pick: Pick): Pick[] {
  const kept = [
    pick,
    ...loadRecent(store).filter((other) => other.kind !== pick.kind || other.value !== pick.value),
  ].slice(0, RECENT_SIZE);
  try {
    store?.setItem(KEY, JSON.stringify(kept));
  } catch {
    // Storage can refuse, as in some private windows; the list is then just this visit's.
  }
  return kept;
}

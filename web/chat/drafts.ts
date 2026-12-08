// The send box's memory: an unsent draft per channel, and the viewer's last sent messages,
// which Up and Down step through. Kept in sessionStorage, so a reload keeps them and closing
// the tab forgets them. No DOM beyond the storage, so it runs under `node --test`.

/** The part of the Web Storage API this uses; sessionStorage in the browser. */
export interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** How many sent messages Up can recall. */
export const RECALL_SIZE = 20;

const draftKey = (channel: string) => `zaal-chat-draft:${channel}`;
const SENT_KEY = "zaal-chat-sent";

export function loadDraft(store: Store | undefined, channel: string): string {
  return attempt(() => store?.getItem(draftKey(channel)), null) ?? "";
}

/** Keeps the channel's draft; an empty one is removed. */
export function saveDraft(store: Store | undefined, channel: string, text: string): void {
  attempt(() => {
    if (text) store?.setItem(draftKey(channel), text);
    else store?.removeItem(draftKey(channel));
  }, undefined);
}

/** The viewer's last sent messages, oldest first. */
export function loadSent(store: Store | undefined): string[] {
  const saved = attempt(() => store?.getItem(SENT_KEY), null);
  if (!saved) return [];
  const parsed: unknown = attempt(() => JSON.parse(saved), []);
  return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
}

/** Adds a sent message, keeping the last RECALL_SIZE and no repeat of the newest. */
export function rememberSent(store: Store | undefined, text: string): string[] {
  const sent = loadSent(store);
  if (sent.at(-1) !== text) sent.push(text);
  const kept = sent.slice(-RECALL_SIZE);
  attempt(() => store?.setItem(SENT_KEY, JSON.stringify(kept)), undefined);
  return kept;
}

/** Where Up and Down have got to: an index into the sent messages, or null when not recalling. */
export type Recall = number | null;

/**
 * Up or Down in the send box. Up starts only in an empty box, and both go on only while the
 * box still holds the recalled message, so they never throw away what the viewer typed.
 * Returns the new place and text, or null to leave the key to the input.
 */
export function step(
  sent: readonly string[],
  at: Recall,
  text: string,
  key: "up" | "down",
): { at: Recall; text: string } | null {
  const recalling = at !== null && text === sent[at];
  if (key === "up") {
    if (recalling) return at > 0 ? { at: at - 1, text: sent[at - 1] } : null;
    if (text !== "" || sent.length === 0) return null;
    return { at: sent.length - 1, text: sent[sent.length - 1] };
  }
  if (!recalling) return null;
  return at < sent.length - 1 ? { at: at + 1, text: sent[at + 1] } : { at: null, text: "" };
}

/** Storage can refuse, as in some private windows; the send box then just forgets. */
function attempt<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch {
    return fallback;
  }
}

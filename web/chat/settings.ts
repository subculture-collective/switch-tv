// The viewer's chat settings, kept in localStorage so that they follow the viewer to every
// channel and to the pop-out chat page, and a change in one tab reaches the others. The store
// is a plain module the panel reads through `useSyncExternalStore`; reading and writing
// storage is guarded, as a browser may refuse it. No DOM beyond `localStorage`, so the parsing
// runs under `node --test`.

export const TEXT_SIZES = ["small", "medium", "large"] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

/** A user the viewer hid, by account; the name is only for the list in the menu. */
export interface HiddenUser {
  id: string;
  name: string;
}

export interface ChatSettings {
  textSize: TextSize;
  timestamps: boolean;
  /** Rows with no space between them. */
  compact: boolean;
  /** Every other row on a tinted background. */
  striped: boolean;
  /** Names in the colour chat gave them; off shows them in the text colour. */
  colors: boolean;
  /** Words that highlight a message like a mention. */
  words: string[];
  hidden: HiddenUser[];
}

export const defaultSettings: ChatSettings = {
  textSize: "medium",
  timestamps: true,
  compact: false,
  striped: false,
  colors: true,
  words: [],
  hidden: [],
};

const KEY = "zaal-chat-settings";
export const MAX_WORDS = 30;
export const MAX_WORD_LENGTH = 40;

/** The words in a comma- or line-separated list, each once, in any letter case. */
export function parseWords(text: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const part of text.split(/[,\n]/)) {
    const word = part.trim().slice(0, MAX_WORD_LENGTH);
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    words.push(word);
  }
  return words.slice(0, MAX_WORDS);
}

/** The settings saved as `raw`; anything missing or of the wrong kind is the default. */
export function parseSettings(raw: string | null): ChatSettings {
  let saved: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw ?? "");
    if (parsed && typeof parsed === "object") saved = parsed as Record<string, unknown>;
  } catch {
    // Not saved yet, or not ours.
  }
  const flag = (name: "timestamps" | "compact" | "striped" | "colors") =>
    typeof saved[name] === "boolean" ? saved[name] : defaultSettings[name];
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  return {
    textSize: TEXT_SIZES.find((size) => size === saved.textSize) ?? defaultSettings.textSize,
    timestamps: flag("timestamps"),
    compact: flag("compact"),
    striped: flag("striped"),
    colors: flag("colors"),
    words: parseWords(
      list(saved.words)
        .filter((word) => typeof word === "string")
        .join(","),
    ),
    hidden: list(saved.hidden).flatMap((user) => {
      const { id, name } = (user ?? {}) as Record<string, unknown>;
      return typeof id === "string" && typeof name === "string" ? [{ id, name }] : [];
    }),
  };
}

let current: ChatSettings | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The settings now; the same object until they change. */
export function getSettings(): ChatSettings {
  current ??= parseSettings(storage()?.getItem(KEY) ?? null);
  return current;
}

/** Changes some settings, for every page that reads them. */
export function updateSettings(change: Partial<ChatSettings>): void {
  current = { ...getSettings(), ...change };
  try {
    storage()?.setItem(KEY, JSON.stringify(current));
  } catch {
    // Kept for this page only.
  }
  for (const listener of listeners) listener();
}

/** Calls `listener` after any change here or in another tab. */
export function subscribeSettings(listener: () => void): () => void {
  const changed = (event: StorageEvent) => {
    if (event.key !== KEY && event.key !== null) return;
    current = parseSettings(event.newValue);
    listener();
  };
  listeners.add(listener);
  globalThis.addEventListener("storage", changed);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener("storage", changed);
  };
}

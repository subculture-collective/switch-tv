// The emoji catalogue (emoji-data.ts, made by scripts/generate-emoji.mjs) and the map from
// shortcode to emoji built from it. The catalogue is large, so it is fetched only when something
// needs it. No DOM, so it runs under `node --test`.

/** The character, its Unicode name, its shortcodes without colons and its CLDR keywords. */
export type Emoji = readonly [
  emoji: string,
  name: string,
  shortcodes: readonly string[],
  keywords: readonly string[],
];

export interface EmojiGroup {
  name: string;
  emoji: readonly Emoji[];
}

let catalogue: readonly EmojiGroup[] | undefined;
let byShortcode: ReadonlyMap<string, string> | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

/** Whether `text` may hold a `:shortcode:`, and so needs the catalogue. */
export function hasShortcode(text: string): boolean {
  return /:[A-Za-z0-9_+-]+:/.test(text);
}

/** Emoji by shortcode; undefined until the catalogue a subscriber asked for is here. */
export function emojiByShortcode(): ReadonlyMap<string, string> | undefined {
  return byShortcode;
}

/** The groups with every emoji, in the Unicode order; undefined until it is here. */
export function emojiGroups(): readonly EmojiGroup[] | undefined {
  return catalogue;
}

/** Fetches the catalogue if nothing has yet, and calls `listener` when it arrives. */
export function subscribeEmoji(listener: () => void): () => void {
  listeners.add(listener);
  if (!loading) loading = load();
  return () => listeners.delete(listener);
}

async function load(): Promise<void> {
  try {
    const { groups } = await import("./emoji-data.ts");
    catalogue = groups;
    byShortcode = new Map(
      groups.flatMap((group) =>
        group.emoji.flatMap(([emoji, , codes]) => codes.map((code) => [code, emoji] as const)),
      ),
    );
    for (const listener of listeners) listener();
  } catch {
    // Offline, or the site was redeployed: shortcodes stay text and the next row tries again.
    loading = undefined;
  }
}

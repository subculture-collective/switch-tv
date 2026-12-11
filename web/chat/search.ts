// Searching emoji and channel emotes, ranked, for the picker and for completion. No DOM, so it
// runs under `node --test`.
import type { Emote } from "../src/emotes.ts";
import type { Emoji } from "./emoji.ts";

/**
 * How well `query` matches an item, lower is better, or undefined for no match. Each
 * space-separated term of the query must match; a term is best as a whole code, then the start
 * of a code, then the start of a word of the item's name or one of its keywords, then anywhere
 * in a code; among codes, a shorter one is closer. Case does not matter.
 */
export function rank(
  query: string,
  codes: readonly string[],
  words: readonly string[],
): number | undefined {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return undefined;
  const lower = codes.map((code) => code.toLowerCase());
  let total = 0;
  for (const term of terms) {
    const tier = termTier(term, lower, words);
    if (tier === undefined) return undefined;
    total += tier;
  }
  return total;
}

function termTier(
  term: string,
  codes: readonly string[],
  words: readonly string[],
): number | undefined {
  if (codes.includes(term)) return 0;
  const shortest = (found: string[]) => Math.min(...found.map((code) => code.length)) / 100;
  const starts = codes.filter((code) => code.startsWith(term));
  if (starts.length > 0) return 1 + shortest(starts);
  if (words.some((word) => word.startsWith(term))) return 2;
  const holds = codes.filter((code) => code.includes(term));
  return holds.length > 0 ? 3 + shortest(holds) : undefined;
}

/** Sorts what matched by rank, keeping the order of equals. */
function best<T>(found: { item: T; rank: number }[], limit: number): T[] {
  return found
    .toSorted((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(({ item }) => item);
}

/** The emotes matching `query`, best first. */
export function searchEmotes(
  query: string,
  emotes: Iterable<Emote>,
  limit = Number.POSITIVE_INFINITY,
): Emote[] {
  const found = [];
  for (const emote of emotes) {
    const score = rank(query, [emote.code], []);
    if (score !== undefined) found.push({ item: emote, rank: score });
  }
  return best(found, limit);
}

/** The emoji matching `query` by shortcode, name or keyword, best first. */
export function searchEmoji(
  query: string,
  emoji: Iterable<Emoji>,
  limit = Number.POSITIVE_INFINITY,
): Emoji[] {
  const found = [];
  for (const item of emoji) {
    const [, name, codes, keywords] = item;
    const score = rank(query, codes, [...name.toLowerCase().split(/[\s-]+/), ...keywords]);
    if (score !== undefined) found.push({ item, rank: score });
  }
  return best(found, limit);
}

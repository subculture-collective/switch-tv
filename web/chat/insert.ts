// Putting an emoji, an emote's code or a completed name into the send box text. No DOM, so it
// runs under `node --test`.
import { countChars, MAX_CHARS } from "./composer.ts";

export interface Spacing {
  /** Keep the piece apart from a word before it (an emote's code is a whole word). */
  lead?: boolean;
  /** Leave a space after it, unless one follows, so the viewer can go on typing. */
  trail?: boolean;
}

/**
 * Replaces `text` from `start` to `end` with `piece`, and returns the new text and where the
 * cursor goes. The trailing space is dropped before the text would pass `max` characters; null when even
 * the piece does not fit, so a pick never makes a message the chat service refuses.
 */
export function insertAt(
  text: string,
  start: number,
  end: number,
  piece: string,
  { lead = false, trail = false }: Spacing = {},
  max = MAX_CHARS,
): { text: string; caret: number } | null {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const wantLead = lead && before !== "" && !/\s$/.test(before);
  const wantTrail = trail && !/^\s/.test(after);
  for (const [head, tail] of [
    [wantLead, wantTrail],
    [wantLead, false],
  ]) {
    const middle = `${head ? " " : ""}${piece}${tail ? " " : ""}`;
    const next = before + middle + after;
    if (countChars(next) <= max) return { text: next, caret: before.length + middle.length };
  }
  return null;
}

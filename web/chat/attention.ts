// Which messages stand out in the log: those for the viewer, and those with a word they asked to
// see. No DOM, so it runs under `node --test`.
import type { Reply } from "./replies.ts";
import { tokenize } from "./tokens.ts";

// The regular expression for a list of words, made once for each list.
const patterns = new WeakMap<readonly string[], RegExp | null>();

/** Whether the text holds one of the words whole, in any letter case. */
function hasWord(text: string, words: readonly string[]): boolean {
  if (words.length === 0) return false;
  if (!patterns.has(words)) {
    const alternatives = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    patterns.set(
      words,
      alternatives.length
        ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}_])`, "iu")
        : null,
    );
  }
  return patterns.get(words)?.test(text) ?? false;
}

/**
 * Whether a message is for the viewer: it mentions them by `@name`, in any letter case, or
 * replies to them, or it holds one of their highlight `words`. `viewer` is null for a guest, who
 * has only words, and the viewer's own messages never count.
 */
export function isHighlighted(
  line: { user: string; text: string; reply?: Reply },
  viewer: string | null,
  words: readonly string[] = [],
): boolean {
  const name = viewer?.toLowerCase();
  if (line.user.toLowerCase() === name) return false;
  if (name) {
    if (line.reply?.user.toLowerCase() === name) return true;
    const mentions = tokenize(line.text).some(
      (token) => token.kind === "mention" && token.name.toLowerCase() === name,
    );
    if (mentions) return true;
  }
  return hasWord(line.text, words);
}

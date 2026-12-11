// Completing what the viewer is typing in the send box: `@` and a name, `:` and an emoji, or a
// bare word that starts a channel emote. No DOM, so it runs under `node --test`; the React box
// in src/components/ChatSuggest.tsx only renders it.
import type { Emote } from "../src/emotes.ts";
import type { EmojiGroup } from "./emoji.ts";
import type { Spacing } from "./insert.ts";
import { searchEmoji, searchEmotes } from "./search.ts";

/** The word the cursor is at the end of, and what it asks for. */
export interface Trigger {
  kind: "name" | "emoji" | "emote";
  /** What follows the `@` or `:`, or the whole bare word. */
  query: string;
  /** Where the word begins, at the `@` or `:`, and where it ends: the cursor. */
  start: number;
  end: number;
}

// As in tokens.ts: a mention is `@` and a name that no letter, digit, `_` or `@` comes before.
// A shortcode is `:` and 2 or more of its characters, after anything but a letter, a digit or
// another colon, so "https:" and "10:30" ask for nothing. A bare word is 2 to 25 letters and
// digits, as an emote's code is, after a space or the start only: a word of a link or of
// "e.g." asks for nothing.
const NAME = /(?<![\p{L}\p{N}_@])@([\p{L}\p{N}_]{0,32})$/u;
const SHORTCODE = /(?<![\p{L}\p{N}:])(:([A-Za-z0-9_+-]{2,}))$/u;
const WORD = /(?<![^\s])([A-Za-z0-9]{2,25})$/;

/** What the text before `caret` asks to complete, or null; null too inside a word. */
export function triggerAt(text: string, caret: number): Trigger | null {
  // Only at the end of a word: completing would leave the rest of it behind.
  if (/^[\p{L}\p{N}_]/u.test(text.slice(caret))) return null;
  const head = text.slice(0, caret);
  const name = NAME.exec(head);
  if (name) return { kind: "name", query: name[1], start: name.index, end: caret };
  const code = SHORTCODE.exec(head);
  if (code) return { kind: "emoji", query: code[2], start: code.index, end: caret };
  const word = WORD.exec(head);
  if (word) return { kind: "emote", query: word[1], start: word.index, end: caret };
  return null;
}

/** The names of those who spoke in the log, the latest speaker first, without the viewer. */
export function recentChatters(
  lines: readonly { user: string }[],
  viewer: string | null,
  limit = 200,
): string[] {
  const seen = new Set<string>(viewer ? [viewer.toLowerCase()] : []);
  const names: string[] = [];
  for (let i = lines.length - 1; i >= 0 && names.length < limit; i--) {
    const key = lines[i].user.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(lines[i].user);
  }
  return names;
}

export interface Suggestion {
  /** What goes in the box in place of the word. */
  insert: string;
  /** What the list shows. */
  label: string;
  /** The shortcode of an emoji, shown beside it. */
  hint?: string;
  /** An emote is shown as its image. */
  emote?: Emote;
}

/** What may be suggested: those who spoke (latest first), the emotes and the emoji. */
export interface Sources {
  chatters: readonly string[];
  emotes?: ReadonlyMap<string, Emote>;
  emoji?: readonly EmojiGroup[];
}

/** The most suggestions a list holds. */
export const LIST_SIZE = 6;

export function suggest(trigger: Trigger, sources: Sources): Suggestion[] {
  const query = trigger.query.toLowerCase();
  if (trigger.kind === "name") {
    return sources.chatters
      .filter((name) => name.toLowerCase().startsWith(query))
      .slice(0, LIST_SIZE)
      .map((name) => ({ insert: `@${name}`, label: `@${name}` }));
  }
  if (trigger.kind === "emoji") {
    const all = sources.emoji?.flatMap((group) => group.emoji) ?? [];
    return searchEmoji(query, all, LIST_SIZE).map(([emoji, , codes]) => ({
      insert: emoji,
      label: emoji,
      hint: `:${codes[0]}:`,
    }));
  }
  // A bare word completes only the start of a code.
  return searchEmotes(query, sources.emotes?.values() ?? [])
    .filter((emote) => emote.code.toLowerCase().startsWith(query))
    .slice(0, LIST_SIZE)
    .map((emote) => ({ insert: emote.code, label: emote.code, emote }));
}

/** How a completion goes in: in place of the word, and a space after it to go on typing. */
export const completionSpacing: Spacing = { trail: true };

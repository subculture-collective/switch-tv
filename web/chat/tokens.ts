// A chat message's text, split into the parts a row renders: plain text, links, mentions and
// emoji. No DOM, so it runs under `node --test`; the React row turns the parts into elements,
// never into HTML. Emotes join these parts in a later change.

export type Token =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; href: string }
  | { kind: "mention"; text: string; name: string }
  | { kind: "emoji"; text: string; emoji: string };

/** What the words of a message may stand for. */
export interface Lookups {
  /** Emoji by shortcode (emoji.ts). */
  emoji?: ReadonlyMap<string, string>;
}

// A link starts with http:// or https:// and runs to the next space. A mention is @ and a
// name, not preceded by a letter, digit or @, so an email address is not one. A shortcode is a
// word between colons; its closing colon is left out of the match, so that it can open the next
// one, and the colon of "https://" closes none.
const PATTERN =
  /https?:\/\/[^\s<>"]+|(?<![\p{L}\p{N}_@])@([\p{L}\p{N}_]{1,32})|:([A-Za-z0-9_+-]+)(?=:(?!\/\/))/gu;

// Characters that more often end the sentence than the link.
const TRAILING = /[.,!?;:'")\]}]/;

/** Splits `text` into tokens; joined, their `text` fields give back `text` unchanged. */
export function tokenize(text: string, lookups: Lookups = {}): Token[] {
  const tokens: Token[] = [];
  let plain = "";
  let last = 0;
  for (const match of text.matchAll(PATTERN)) {
    // It starts on the closing colon of the shortcode before.
    if (match.index < last) continue;
    let found = match[0];
    let token: Token | undefined;
    if (match[1] !== undefined) {
      token = { kind: "mention", text: found, name: match[1] };
    } else if (match[2] !== undefined) {
      const emoji = lookups.emoji?.get(match[2].toLowerCase());
      if (emoji) {
        found += ":";
        token = { kind: "emoji", text: found, emoji };
      }
    } else {
      found = trimLink(found);
      const href = safeHref(found);
      if (href) token = { kind: "link", text: found, href };
    }
    if (!token) continue;
    plain += text.slice(last, match.index);
    if (plain) tokens.push({ kind: "text", text: plain });
    plain = "";
    tokens.push(token);
    last = match.index + found.length;
  }
  plain += text.slice(last);
  if (plain) tokens.push({ kind: "text", text: plain });
  return tokens;
}

/**
 * Drops punctuation after a link, which more often ends the sentence, but keeps a closing
 * bracket whose opening one is inside the link, as in Wikipedia addresses.
 */
function trimLink(link: string): string {
  let end = link.length;
  while (end > 0 && TRAILING.test(link[end - 1])) {
    const body = link.slice(0, end - 1);
    if (link[end - 1] === ")" && count(body, "(") > count(body, ")")) break;
    end -= 1;
  }
  return link.slice(0, end);
}

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

/** The link's normalised address, or undefined if it is not a valid http(s) URL. */
function safeHref(text: string): string | undefined {
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (!url.hostname) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

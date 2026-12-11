// Users the viewer hid: their messages, and replies that quote them, leave this viewer's log.
// The list is part of the settings (settings.ts), by account. No DOM, so it runs under
// `node --test`.
import type { Reply } from "./replies.ts";
import type { HiddenUser } from "./settings.ts";

/**
 * The lines to show: those of users who are not hidden, and not replies to a hidden user. A
 * reply names the user it quotes, not their account, so that is matched by name, in any letter
 * case. The same lines when none is hidden.
 */
export function withoutHidden<L extends { userId: string; reply?: Reply }>(
  lines: readonly L[],
  hidden: readonly HiddenUser[],
): readonly L[] {
  if (hidden.length === 0) return lines;
  const ids = new Set(hidden.map((user) => user.id));
  const names = new Set(hidden.map((user) => user.name.toLowerCase()));
  return lines.filter(
    (line) => !ids.has(line.userId) && !(line.reply && names.has(line.reply.user.toLowerCase())),
  );
}

/** The list with this user added, or taken off it if it had them. */
export function toggleHidden(hidden: readonly HiddenUser[], user: HiddenUser): HiddenUser[] {
  return hidden.some((other) => other.id === user.id)
    ? hidden.filter((other) => other.id !== user.id)
    : [...hidden, user];
}

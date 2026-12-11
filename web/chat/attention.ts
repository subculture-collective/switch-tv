// Which messages are for the viewer, and so stand out in the log. No DOM, so it runs under
// `node --test`.
import type { Reply } from "./replies.ts";
import { tokenize } from "./tokens.ts";

/**
 * Whether a message mentions the viewer by `@name`, in any letter case, or replies to them.
 * `viewer` is null for a guest, and the viewer's own messages never count.
 */
export function mentionsViewer(
  line: { user: string; text: string; reply?: Reply },
  viewer: string | null,
): boolean {
  if (!viewer) return false;
  const name = viewer.toLowerCase();
  if (line.user.toLowerCase() === name) return false;
  if (line.reply?.user.toLowerCase() === name) return true;
  return tokenize(line.text).some(
    (token) => token.kind === "mention" && token.name.toLowerCase() === name,
  );
}

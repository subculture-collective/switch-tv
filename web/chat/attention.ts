// Which messages are for the viewer, and so stand out in the log. No DOM, so it runs under
// `node --test`.
import { tokenize } from "./tokens.ts";

/**
 * Whether a message mentions the viewer by `@name`, in any letter case. `viewer` is null for a
 * guest, and the viewer's own messages never count.
 */
export function mentionsViewer(
  line: { user: string; text: string },
  viewer: string | null,
): boolean {
  if (!viewer) return false;
  const name = viewer.toLowerCase();
  if (line.user.toLowerCase() === name) return false;
  return tokenize(line.text).some(
    (token) => token.kind === "mention" && token.name.toLowerCase() === name,
  );
}

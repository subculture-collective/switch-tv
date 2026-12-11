// Replies: the quote chatd puts on a message that answers another (control/chat/reply.go).
// No DOM, so it runs under `node --test`.

export interface Reply {
  id: string;
  user: string;
  /** The start of the message replied to; empty once it is deleted. */
  text: string;
}

/** Whether a message answers one of the viewer's. A guest, with no name, has none. */
export function repliesTo(reply: Reply | undefined, viewer: string): boolean {
  return viewer !== "" && reply?.user === viewer;
}

/** The lines with no text left quoted from a deleted message; the same ones if none was. */
export function unquote<L extends { reply?: Reply }>(
  lines: readonly L[],
  deleted: ReadonlySet<string>,
): readonly L[] {
  const quotes = (line: L) => Boolean(line.reply?.text && deleted.has(line.reply.id));
  if (!lines.some(quotes)) return lines;
  return lines.map((line) =>
    quotes(line) && line.reply ? { ...line, reply: { ...line.reply, text: "" } } : line,
  );
}

// Replying in chat: a row's reply button and its quote of the message it answers, and the
// line over the send box that says who is being answered.
import { type MouseEvent, useCallback, useRef, useState } from "react";
import type { Reply } from "../../chat/replies.ts";
import type { ChatLine } from "../../chat/room.ts";

/** The message a row answers; a click scrolls to it if the log still has it. */
export function ReplyQuote({ reply }: { reply: Reply }) {
  function find(event: MouseEvent<HTMLButtonElement>) {
    const parent = event.currentTarget.closest("ul")?.querySelector(`[data-id="${reply.id}"]`);
    parent?.scrollIntoView({ block: "nearest" });
    parent?.animate([{ background: "var(--rule)" }, { background: "transparent" }], 1500);
  }
  return (
    <button type="button" className="chat-quote" onClick={find}>
      <span aria-hidden="true">↩ </span>
      <b>{reply.user}</b>: {reply.text || <i>deleted</i>}
    </button>
  );
}

export function ReplyButton({
  line,
  onReply,
}: {
  line: ChatLine;
  onReply: (line: ChatLine) => void;
}) {
  return (
    <button
      type="button"
      className="chat-reply"
      aria-label={`Reply to ${line.user}`}
      title="Reply"
      onClick={() => onReply(line)}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M6 3 2 7l4 4M2 7h7a5 5 0 0 1 5 5v1" />
      </svg>
    </button>
  );
}

export function ReplyingTo({ line, cancel }: { line: ChatLine; cancel: () => void }) {
  return (
    <p className="chat-replying">
      <span>
        Replying to <b>{line.user}</b>: {line.text}
      </span>
      <button type="button" aria-label="Cancel reply" title="Cancel reply" onClick={cancel}>
        ×
      </button>
    </p>
  );
}

/** Which line the send box answers, per channel, and the box to focus when one is picked. */
export function useReply(channel: string) {
  const [picked, setPicked] = useState<{ channel: string; line: ChatLine } | null>(null);
  const box = useRef<HTMLInputElement>(null);
  const replyTo = picked?.channel === channel ? picked.line : null;
  // Stable, so that picking a line does not render every row again.
  const setReplyTo = useCallback(
    (line: ChatLine | null) => {
      setPicked(line && { channel, line });
      if (line) box.current?.focus();
    },
    [channel],
  );
  return { replyTo, setReplyTo, box };
}

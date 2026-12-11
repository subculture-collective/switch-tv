// One chat message as a row of the log: the local time, the sender and the text, with links
// and mentions made from web/chat/tokens.ts. Text is only ever rendered as text.
import { memo } from "react";
import { mentionsViewer } from "../../chat/attention.ts";
import type { ChatLine } from "../../chat/room.ts";
import { tokenize } from "../../chat/tokens.ts";
import { ChatName } from "./ChatName.tsx";
import { ReplyButton, ReplyQuote } from "./ChatReply.tsx";

interface Props {
  line: ChatLine;
  /** The signed-in account's name; null for a guest. */
  viewer: string | null;
  /** Gives the row a reply button. */
  onReply?: (line: ChatLine) => void;
}

export const ChatRow = memo(function ChatRow({ line, viewer, onReply }: Props) {
  const classes = ["chat-row"];
  if (line.pending) classes.push("pending");
  if (mentionsViewer(line, viewer)) classes.push("mentions-viewer");
  return (
    <li data-id={line.id} data-received-at={line.receivedAtMs} className={classes.join(" ")}>
      {line.reply && <ReplyQuote reply={line.reply} />}
      <time className="chat-time" dateTime={new Date(line.receivedAtMs).toISOString()}>
        {new Date(line.receivedAtMs).toLocaleTimeString()}
      </time>{" "}
      <ChatName user={line.user} color={line.color} badges={line.badges} />:{" "}
      <span className="chat-text">
        {tokenize(line.text).map((token, index) => {
          const key = `${index}`;
          if (token.kind === "link") {
            return (
              <a key={key} href={token.href} target="_blank" rel="noopener noreferrer nofollow">
                {token.text}
              </a>
            );
          }
          if (token.kind === "mention") {
            return (
              <span key={key} className="chat-mention">
                {token.text}
              </span>
            );
          }
          return token.text;
        })}
      </span>
      {line.pending && <span className="chat-note"> (waiting for review)</span>}
      {onReply && !line.pending && <ReplyButton line={line} onReply={onReply} />}
    </li>
  );
});

// One chat message as a row of the log: the local time, the sender and the text, with links
// and mentions made from web/chat/tokens.ts. Text is only ever rendered as text.
import { memo } from "react";
import type { ChatLine } from "../../chat/room.ts";
import { tokenize } from "../../chat/tokens.ts";
import { ChatName } from "./ChatName.tsx";

export const ChatRow = memo(function ChatRow({ line }: { line: ChatLine }) {
  return (
    <li
      data-id={line.id}
      data-received-at={line.receivedAtMs}
      className={line.pending ? "chat-row pending" : "chat-row"}
    >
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
    </li>
  );
});

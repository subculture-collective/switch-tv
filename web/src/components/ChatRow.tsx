// One chat message as a row of the log: the local time, the sender and the text, with links,
// mentions and emoji made from web/chat/tokens.ts. Text is only ever rendered as text.
import { memo, useSyncExternalStore } from "react";
import { mentionsViewer } from "../../chat/attention.ts";
import { emojiByShortcode, hasShortcode, subscribeEmoji } from "../../chat/emoji.ts";
import type { ChatLine } from "../../chat/room.ts";
import { tokenize } from "../../chat/tokens.ts";

interface Props {
  line: ChatLine;
  /** The signed-in account's name; null for a guest. */
  viewer: string | null;
}

/** For rows that need no catalogue, so that they do not fetch it. */
const noEmoji = () => () => {};

export const ChatRow = memo(function ChatRow({ line, viewer }: Props) {
  const emoji = useSyncExternalStore(
    hasShortcode(line.text) ? subscribeEmoji : noEmoji,
    emojiByShortcode,
  );
  const classes = ["chat-row"];
  if (line.pending) classes.push("pending");
  if (mentionsViewer(line, viewer)) classes.push("mentions-viewer");
  return (
    <li data-id={line.id} data-received-at={line.receivedAtMs} className={classes.join(" ")}>
      <time className="chat-time" dateTime={new Date(line.receivedAtMs).toISOString()}>
        {new Date(line.receivedAtMs).toLocaleTimeString()}
      </time>{" "}
      <span className="chat-user">{line.user}</span>:{" "}
      <span className="chat-text">
        {tokenize(line.text, { emoji }).map((token, index) => {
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
          if (token.kind === "emoji") {
            return (
              <span key={key} title={token.text}>
                {token.emoji}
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

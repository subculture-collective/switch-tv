// One chat message as a row of the log: the local time, the sender and the text, with links,
// mentions, emoji and emotes made from web/chat/tokens.ts. Text is only ever rendered as text.
import { memo, useSyncExternalStore } from "react";
import { isHighlighted } from "../../chat/attention.ts";
import type { CardTarget } from "../../chat/card.ts";
import { emojiByShortcode, hasShortcode, subscribeEmoji } from "../../chat/emoji.ts";
import type { ChatLine } from "../../chat/room.ts";
import { tokenize } from "../../chat/tokens.ts";
import type { Emote } from "../emotes.ts";
import { ChatEmote } from "./ChatEmote.tsx";
import { DeleteButton } from "./ChatModerate.tsx";
import { ChatName } from "./ChatName.tsx";
import { ReplyButton, ReplyQuote } from "./ChatReply.tsx";

export interface Props {
  line: ChatLine;
  /** The signed-in account's name; null for a guest. */
  viewer: string | null;
  /** The channel's emotes by code, once read. */
  emotes: ReadonlyMap<string, Emote> | undefined;
  /** Words that highlight a message, from the viewer's settings. */
  words: readonly string[];
  /** Gives the row a reply button. */
  onReply?: (line: ChatLine) => void;
  /** Finds the message a reply quotes, by its ID. */
  onQuote: (id: string) => void;
  /** Gives the row a button that deletes the message, for moderators. */
  onDelete?: (line: ChatLine) => void;
  /** Opens a user's card from their name or a mention. */
  onUser?: (target: CardTarget) => void;
}

/** For rows that need no catalogue, so that they do not fetch it. */
const noEmoji = () => () => {};

export const ChatRow = memo(function ChatRow({
  line,
  viewer,
  emotes,
  words,
  onReply,
  onQuote,
  onUser,
  onDelete,
}: Props) {
  const emoji = useSyncExternalStore(
    hasShortcode(line.text) ? subscribeEmoji : noEmoji,
    emojiByShortcode,
  );
  const classes = ["chat-row"];
  if (line.pending) classes.push("pending");
  if (line.ordinal % 2) classes.push("odd");
  if (line.deleted) classes.push("deleted");
  else if (isHighlighted(line, viewer, words)) classes.push("mentions-viewer");
  return (
    <li data-id={line.id} data-received-at={line.receivedAtMs} className={classes.join(" ")}>
      {line.reply && <ReplyQuote reply={line.reply} onQuote={onQuote} />}
      <time className="chat-time" dateTime={new Date(line.receivedAtMs).toISOString()}>
        {new Date(line.receivedAtMs).toLocaleTimeString()}
      </time>{" "}
      <ChatName
        user={line.user}
        color={line.color}
        badges={line.badges}
        onOpen={
          onUser &&
          (() =>
            onUser({
              name: line.user,
              userId: line.userId,
              color: line.color,
              badges: line.badges,
            }))
        }
      />
      :{" "}
      <span className="chat-text">
        {tokenize(line.text, { emoji, emotes }).map((token, index) => {
          const key = `${index}`;
          if (token.kind === "link") {
            return (
              <a key={key} href={token.href} target="_blank" rel="noopener noreferrer nofollow">
                {token.text}
              </a>
            );
          }
          if (token.kind === "mention") {
            if (!onUser) {
              return (
                <span key={key} className="chat-mention">
                  {token.text}
                </span>
              );
            }
            return (
              <button
                key={key}
                type="button"
                className="chat-mention"
                aria-haspopup="dialog"
                onClick={() => onUser({ name: token.name })}
              >
                {token.text}
              </button>
            );
          }
          if (token.kind === "emoji") {
            return (
              <span key={key} title={token.text}>
                {token.emoji}
              </span>
            );
          }
          if (token.kind === "emote") return <ChatEmote key={key} emote={token.emote} />;
          return token.text;
        })}
      </span>
      {line.pending && <span className="chat-note"> (waiting for review)</span>}
      {line.deleted && (
        <span className="chat-note">{line.text ? " (deleted)" : "message deleted"}</span>
      )}
      {onReply && !line.pending && !line.deleted && <ReplyButton line={line} onReply={onReply} />}
      {onDelete && !line.pending && !line.deleted && (
        <DeleteButton line={line} onDelete={onDelete} />
      )}
    </li>
  );
});

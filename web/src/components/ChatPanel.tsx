// The chat panel: a stream's messages, each held until the picture reaches it, and a box to
// send. Used on its own by the pop-out chat page and beside the video on the watch page.
import {
  type FormEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { countChars, MAX_CHARS, roomRules, sendBlock } from "../../chat/composer.ts";
import {
  loadDraft,
  loadSent,
  type Recall,
  rememberSent,
  saveDraft,
  step,
} from "../../chat/drafts.ts";
import { ChatRoom, initialChat, type RoomRules } from "../../chat/room.ts";
import type { ChatConfig } from "../config.ts";
import type { Held } from "../moderation.ts";
import "../styles/chat.css";
import { useEmotes } from "./ChatEmote.tsx";
import { ReplyingTo, useReply } from "./ChatReply.tsx";
import { ChatRow } from "./ChatRow.tsx";

interface Props {
  config: ChatConfig;
  /** The capture time of the frame on screen, in Unix milliseconds; undefined shows at once. */
  frameTime?: () => number | undefined;
  /** Prefixed to the panel's element ids, so a page can hold it beside others ("chat-"). */
  idPrefix?: string;
}

export function ChatPanel({ config, frameTime, idPrefix = "" }: Props) {
  const room = useRoom(config);
  // The latest picture clock, read on every check.
  if (room) room.frameTime = frameTime ?? (() => undefined);
  const {
    status,
    lines,
    dropped,
    canSend,
    viewer,
    room: rules,
    sendError,
    held,
  } = useSyncExternalStore(room?.subscribe ?? noUpdates, room?.getState ?? (() => initialChat));
  const emotes = useEmotes(config.channel);
  const [text, setText] = useDraft(config.channel);
  const { replyTo, setReplyTo, box } = useReply(config.channel);
  // Where Up and Down have got to in the viewer's sent messages.
  const recall = useRef<Recall>(null);
  const now = useClock(rules);
  const block = canSend ? sendBlock(rules, now) : null;
  const chars = countChars(text);
  const tooLong = chars > MAX_CHARS;
  const log = useRef<HTMLUListElement>(null);
  const atEnd = useRef(true);

  // Follow the newest message if the log was scrolled to the end before it came.
  useLayoutEffect(() => {
    const element = log.current;
    if (lines.length && element && atEnd.current) element.scrollTop = element.scrollHeight;
  }, [lines]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (block || tooLong) return;
    const sent = text;
    const parent = replyTo;
    setText("");
    setReplyTo(null);
    recall.current = null;
    try {
      if (!room) throw new Error("not connected");
      await room.send(sent, parent?.id);
      rememberSent(session(), sent);
    } catch {
      setText((current) => current || sent);
      if (parent) setReplyTo(parent);
    }
  }

  const id = (name: string) => `${idPrefix}${name}`;
  return (
    <section className="chat-panel" aria-label="Chat">
      <p id={id("status")} role="status" className="chat-status">
        {status}
      </p>
      {held && room && <HeldQueue held={held} decide={(...args) => void room.decide(...args)} />}
      <ul
        id={id("log")}
        ref={log}
        className="chat-log"
        aria-live="polite"
        onScroll={(event) => {
          const element = event.currentTarget;
          atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 4;
        }}
      >
        {lines.map((line) => (
          <ChatRow
            key={line.id}
            line={line}
            viewer={viewer}
            emotes={emotes}
            onReply={canSend && !rules.banned ? setReplyTo : undefined}
          />
        ))}
      </ul>
      <p id={id("dropped")} className="chat-dropped" hidden={dropped === 0}>
        {dropped} messages not shown while chat was busy
      </p>
      {!canSend && (
        <p className="chat-signin">
          <a href="/account.html">Sign in or sign up</a> to chat
        </p>
      )}
      {roomRules(rules).map((rule) => (
        <p key={rule} className="chat-rule">
          {rule}
        </p>
      ))}
      {block && (
        <p id={id("blocked")} className="chat-blocked">
          {block.text}
        </p>
      )}
      {sendError && (
        <p id={id("error")} className="chat-error" role="alert">
          {sendError.text}
        </p>
      )}
      {replyTo && <ReplyingTo line={replyTo} cancel={() => setReplyTo(null)} />}
      <form id={id("send")} className="chat-send" onSubmit={send}>
        <input
          ref={box}
          id={id("text")}
          aria-label="Message"
          aria-describedby={id("count")}
          autoComplete="off"
          required
          disabled={!canSend || Boolean(rules.banned)}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setReplyTo(null);
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            const key = event.key === "ArrowUp" ? "up" : "down";
            const place = step(loadSent(session()), recall.current, text, key);
            if (!place) return;
            event.preventDefault();
            recall.current = place.at;
            setText(place.text);
          }}
        />
        <button className="btn fill" type="submit" disabled={!canSend || Boolean(block) || tooLong}>
          Send
        </button>
      </form>
      <p
        id={id("count")}
        className={tooLong ? "chat-count over" : "chat-count"}
        hidden={!canSend || chars === 0}
      >
        {chars}/{MAX_CHARS}
      </p>
    </section>
  );
}

const noUpdates = () => () => {};

/** Moderators' list of messages waiting for review, folded behind its count. */
function HeldQueue({
  held,
  decide,
}: {
  held: readonly Held[];
  decide: (id: string, decision: "approve" | "reject") => void;
}) {
  return (
    <details className="chat-held">
      <summary>
        Held for review <span className="chat-held-count">{held.length}</span>
      </summary>
      {held.length === 0 && <p className="chat-held-empty">Nothing is waiting.</p>}
      <ul aria-label="Held for review">
        {held.map((message) => (
          <li key={message.id} data-id={message.id}>
            <p>
              <span className="chat-user">{message.user}</span>: {message.text}{" "}
              <span className="chat-held-reason">
                ({message.reason === "link" ? "link" : "flagged"})
              </span>
            </p>
            <span className="chat-held-actions">
              <button type="button" className="btn" onClick={() => decide(message.id, "approve")}>
                Approve
              </button>
              <button type="button" className="btn" onClick={() => decide(message.id, "reject")}>
                Reject
              </button>
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** sessionStorage, or nothing where the browser refuses it. */
function session(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

/** The send box's text, kept as the channel's draft until it is sent. */
function useDraft(
  channel: string,
): [string, (text: string | ((current: string) => string)) => void] {
  const [draft, setDraft] = useState(() => ({ channel, text: loadDraft(session(), channel) }));
  // Another channel brings back its own draft.
  const current =
    draft.channel === channel ? draft : { channel, text: loadDraft(session(), channel) };
  if (current !== draft) setDraft(current);
  const setText = (next: string | ((text: string) => string)) => {
    setDraft((previous) => {
      const text = typeof next === "function" ? next(previous.text) : next;
      saveDraft(session(), previous.channel, text);
      return { channel: previous.channel, text };
    });
  };
  return [current.text, setText];
}

/** The time now, ticking every quarter second while a time-out or slow-mode wait runs. */
function useClock(rules: RoomRules): number {
  const [now, setNow] = useState(Date.now);
  const until = Math.max(rules.timeoutUntil, rules.nextSendAt);
  useEffect(() => {
    setNow(Date.now());
    if (until <= Date.now()) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= until) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [until]);
  return now;
}

/** One room per channel, made on mount and stopped on unmount (StrictMode does both twice). */
function useRoom({ gatewayUrl, channel }: ChatConfig): ChatRoom | null {
  const [room, setRoom] = useState<ChatRoom | null>(null);
  useEffect(() => {
    const current = new ChatRoom({ gatewayUrl, channel });
    setRoom(current);
    void current.start();
    return () => current.stop();
  }, [gatewayUrl, channel]);
  return room;
}

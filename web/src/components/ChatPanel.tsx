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
import { ChatRoom, initialChat, type RoomRules } from "../../chat/room.ts";
import type { ChatConfig } from "../config.ts";
import "../styles/chat.css";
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
    room: rules,
    sendError,
  } = useSyncExternalStore(room?.subscribe ?? noUpdates, room?.getState ?? (() => initialChat));
  const [text, setText] = useState("");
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
    setText("");
    try {
      if (!room) throw new Error("not connected");
      await room.send(sent);
    } catch {
      setText((current) => current || sent);
    }
  }

  const id = (name: string) => `${idPrefix}${name}`;
  return (
    <section className="chat-panel" aria-label="Chat">
      <p id={id("status")} role="status" className="chat-status">
        {status}
      </p>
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
          <ChatRow key={line.id} line={line} />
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
      <form id={id("send")} className="chat-send" onSubmit={send}>
        <input
          id={id("text")}
          aria-label="Message"
          aria-describedby={id("count")}
          autoComplete="off"
          required
          disabled={!canSend || Boolean(rules.banned)}
          value={text}
          onChange={(event) => setText(event.target.value)}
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

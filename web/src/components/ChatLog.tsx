// The chat log: only the rows in view are mounted. It follows the newest message until the
// viewer scrolls up, then holds still and offers a button back to the end. The arithmetic is in
// web/chat/virtual.ts.
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { withoutHidden } from "../../chat/hidden.ts";
import type { ChatLine } from "../../chat/room.ts";
import { getSettings, subscribeSettings } from "../../chat/settings.ts";
import { LogView } from "../../chat/virtual.ts";
import { useLinkPreview } from "./ChatPreview.tsx";
import { ChatRow, type Props as RowProps } from "./ChatRow.tsx";

interface Props extends Omit<RowProps, "line" | "onQuote" | "words"> {
  id: string;
  lines: readonly ChatLine[];
}

export function ChatLog({ id, lines: all, ...row }: Props) {
  const list = useRef<HTMLUListElement>(null);
  const settings = useSyncExternalStore(subscribeSettings, getSettings);
  const lines = useMemo(() => withoutHidden(all, settings.hidden), [all, settings.hidden]);
  const [view] = useState(() => new LogView());
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  // Where the log was last scrolled to from here, to tell the viewer's scrolling apart; -1
  // when the next position is ours to set whatever it is now.
  const placed = useRef(-1);
  view.update(lines);
  const { start, end, above, below } = view.slice();
  const { paused, unseen } = view;
  // controld gives link previews to accounts only.
  const preview = useLinkPreview(row.viewer !== null);

  // Rows mounted on the way back to the end are old news, so announcing starts a frame later.
  const [live, setLive] = useState(true);
  if (paused && live) setLive(false);
  useEffect(() => {
    if (paused || live) return;
    const frame = requestAnimationFrame(() => setLive(true));
    return () => cancelAnimationFrame(frame);
  }, [paused, live]);

  /** Takes a scroll the viewer made; false when there was none. */
  function read(log: HTMLUListElement): boolean {
    if (placed.current < 0 || Math.abs(log.scrollTop - placed.current) < 1) return false;
    placed.current = log.scrollTop;
    view.scrolled(log.scrollTop, log.scrollHeight - log.scrollTop - log.clientHeight < 4);
    return true;
  }

  /** Measures the mounted rows and scrolls the log to where it belongs. */
  function sync(log: HTMLUListElement): void {
    // Hidden: nothing to measure, and the browser may move the scroll position meanwhile.
    if (!log.clientHeight) {
      placed.current = -1;
      return;
    }
    // The viewer may have scrolled up with the scroll event still to come. At the very end,
    // the browser moved it there itself, as rows left.
    let changed = log.scrollTop < log.scrollHeight - log.clientHeight - 1 && read(log);
    changed = view.resize(log.clientHeight) || changed;
    for (const row of log.children as HTMLCollectionOf<HTMLElement>) {
      changed = view.measure(row.dataset.id ?? "", row.getBoundingClientRect().height) || changed;
    }
    if (view.paused && log.scrollHeight <= log.clientHeight) {
      view.follow();
      changed = true;
    }
    if (changed) redraw();
    // At once, so nothing is painted out of place. Only mounted rows were measured, so the
    // space around them still fits.
    const top = view.top() ?? log.scrollHeight - log.clientHeight;
    if (Math.abs(log.scrollTop - top) >= 1) log.scrollTop = top;
    placed.current = log.scrollTop;
  }

  // After every render, and when the log or a row changes size, as when an image loads.
  useLayoutEffect(() => {
    const log = list.current;
    if (!log) return;
    sync(log);
    const observer = new ResizeObserver(() => sync(log));
    observer.observe(log);
    for (const row of log.children) observer.observe(row, { box: "border-box" });
    return () => observer.disconnect();
  });

  // Flashes a message, and first pauses the log at it if it is out of view. Nothing happens
  // when it is no longer loaded. Stable, so that rows do not render again.
  const find = useCallback(
    (message: string) => {
      const log = list.current;
      if (!log) return;
      const mounted = () => log.querySelector(`[data-id="${message}"]`);
      if (!inView(log, mounted())) {
        if (!view.jumpTo(message)) return;
        placed.current = -1;
        flushSync(redraw);
      }
      mounted()?.animate([{ background: "var(--rule)" }, { background: "transparent" }], 1500);
    },
    [view],
  );

  return (
    <div className="chat-log-box">
      <ul
        id={id}
        ref={list}
        className={[
          "chat-log",
          `size-${settings.textSize}`,
          settings.timestamps ? "" : "no-time",
          settings.compact ? "compact" : "",
          settings.striped ? "striped" : "",
          settings.colors ? "" : "plain-names",
        ]
          .filter(Boolean)
          .join(" ")}
        aria-live={live && !paused ? "polite" : "off"}
        style={{ "--above": `${above}px`, "--below": `${below}px` } as CSSProperties}
        onScroll={(event) => {
          if (read(event.currentTarget)) redraw();
        }}
        {...preview.handlers}
      >
        {lines.slice(start, end).map((line) => (
          <ChatRow key={line.id} line={line} onQuote={find} words={settings.words} {...row} />
        ))}
      </ul>
      {preview.card}
      {paused && (
        <button
          type="button"
          className="btn fill chat-jump"
          onClick={() => {
            view.follow();
            placed.current = -1;
            redraw();
          }}
        >
          {unseen === 0 ? "Back to the end" : `${unseen} new message${unseen === 1 ? "" : "s"}`}
        </button>
      )}
    </div>
  );
}

/** Whether a row is wholly in view. */
function inView(log: Element, row: Element | null): boolean {
  if (!row) return false;
  const { top, bottom } = log.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  return box.top >= top && box.bottom <= bottom;
}

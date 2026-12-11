// The chat column on the right of the watch page: a header with collapse and pop-out, the chat
// panel, and a handle on its left edge that sets its width by dragging or with the arrow keys.
import type { KeyboardEvent, PointerEvent, ReactNode } from "react";
import { ChatSettings } from "../ChatSettings.tsx";

export const CHAT_MIN = 260;
export const CHAT_MAX = 640;
const STEP = 20;

interface Props {
  width: number;
  setWidth: (width: number) => void;
  collapse: () => void;
  popOut: string;
  children: ReactNode;
}

export function ChatColumn({ width, setWidth, collapse, popOut, children }: Props) {
  const clamp = (value: number) => Math.round(Math.min(CHAT_MAX, Math.max(CHAT_MIN, value)));

  const drag = (event: PointerEvent<HTMLDivElement>) => {
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = width;
    let latest = width;
    const move = (moved: globalThis.PointerEvent) => {
      latest = clamp(startWidth + startX - moved.clientX);
      document.documentElement.style.setProperty("--chat-width", `${latest}px`);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      document.documentElement.style.removeProperty("--chat-width");
      setWidth(latest);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end, { once: true });
    handle.addEventListener("pointercancel", end, { once: true });
  };

  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const change: Record<string, number> = {
      ArrowLeft: width + STEP,
      ArrowRight: width - STEP,
      Home: CHAT_MAX,
      End: CHAT_MIN,
    };
    const next = change[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setWidth(clamp(next));
  };

  return (
    <aside className="watch-chat" aria-label="Stream chat">
      {/* biome-ignore lint/a11y/useSemanticElements: an hr cannot be dragged or focused */}
      <div
        className="chat-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Chat width"
        aria-valuemin={CHAT_MIN}
        aria-valuemax={CHAT_MAX}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={drag}
        onKeyDown={key}
      />
      <header className="chat-head">
        <button
          type="button"
          className="icon-button"
          aria-label="Collapse chat"
          title="Collapse chat"
          onClick={collapse}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M4 5v14M8 12h12m-5-5 5 5-5 5" />
          </svg>
        </button>
        <h2>Stream chat</h2>
        <ChatSettings />
        <a
          className="icon-button"
          href={popOut}
          target="_blank"
          rel="noopener"
          title="Pop out chat"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />
          </svg>
          <span className="sr">Pop out chat</span>
        </a>
      </header>
      {children}
    </aside>
  );
}

// The card that shows what a link in the chat log leads to, on hovering it, on reaching it with
// the keyboard, or on a long press. Nothing is loaded before that. It is held by the log rather
// than by each link, and is a popover in the body, so the log neither clips nor announces it.
import {
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { type LinkPreview, loadPreview } from "../../chat/preview.ts";

/** How long the pointer rests on a link before its card opens, and how long it may be away. */
const HOVER_MS = 300;
const AWAY_MS = 200;
/** A long press; under the half second after which a phone opens its own menu. */
const PRESS_MS = 450;

/** The event handlers for the log, and the open card if there is one. */
export function useLinkPreview(enabled: boolean) {
  const [link, setLink] = useState<HTMLAnchorElement | null>(null);
  const timer = useRef<number>(undefined);
  // Whether the touch in progress opened a card, so that lifting it does not follow the link.
  const pressed = useRef(false);
  const stay = () => clearTimeout(timer.current);
  function soon(next: HTMLAnchorElement | null, ms: number) {
    stay();
    timer.current = window.setTimeout(() => {
      pressed.current = next !== null;
      setLink(next);
    }, ms);
  }

  useEffect(() => () => clearTimeout(timer.current), []);

  // The row it is in may have left the log.
  useEffect(() => {
    if (link && !link.isConnected) setLink(null);
  });

  useEffect(() => {
    if (!link) return;
    const key = (event: KeyboardEvent) => event.key === "Escape" && setLink(null);
    const press = (event: Event) => {
      if (!(event.target as Element).closest(".chat-preview")) setLink(null);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", press);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", press);
    };
  }, [link]);

  const handlers = {
    onPointerOver(event: PointerEvent) {
      const over = linkAt(event);
      if (!over || event.pointerType === "touch") return;
      if (over === link) stay();
      else soon(over, HOVER_MS);
    },
    onPointerOut(event: PointerEvent) {
      if (linkAt(event) && event.pointerType !== "touch") soon(null, AWAY_MS);
    },
    onFocus(event: FocusEvent) {
      const focused = linkAt(event);
      if (focused?.matches(":focus-visible")) soon(focused, HOVER_MS);
    },
    onBlur(event: FocusEvent) {
      if (linkAt(event)) soon(null, AWAY_MS);
    },
    onPointerDown(event: PointerEvent) {
      pressed.current = false;
      const held = linkAt(event);
      if (held && event.pointerType === "touch") soon(held, PRESS_MS);
      else stay();
    },
    onPointerUp(event: PointerEvent) {
      if (event.pointerType === "touch") stay();
    },
    // Scrolling, for one.
    onPointerCancel: stay,
    onContextMenu(event: MouseEvent) {
      const { pointerType } = event.nativeEvent as globalThis.PointerEvent;
      if (linkAt(event) && pointerType === "touch") event.preventDefault();
    },
    onClick(event: MouseEvent) {
      if (pressed.current && linkAt(event) && isTouch(event)) event.preventDefault();
    },
  };
  return {
    handlers: enabled ? handlers : undefined,
    card: enabled && link && (
      <LinkCard key={link.href} link={link} stay={stay} leave={() => soon(null, AWAY_MS)} />
    ),
  };
}

const isTouch = (event: MouseEvent) =>
  (event.nativeEvent as globalThis.PointerEvent).pointerType === "touch";

/** The link in a message that an event is on. */
function linkAt(event: { target: EventTarget }): HTMLAnchorElement | null {
  return (event.target as Element).closest<HTMLAnchorElement>(".chat-text a");
}

interface CardProps {
  link: HTMLAnchorElement;
  /** Keeps the card open, and closes it. */
  stay: () => void;
  leave: () => void;
}

function LinkCard({ link, stay, leave }: CardProps) {
  const card = useRef<HTMLDivElement>(null);
  // Undefined until the answer comes, and null if there is no preview.
  const [preview, setPreview] = useState<LinkPreview | null>();
  const { href } = link;
  useEffect(() => {
    let current = true;
    loadPreview(href).then(
      (found) => current && setPreview(found),
      () => current && setPreview(null),
    );
    return () => {
      current = false;
    };
  }, [href]);

  useLayoutEffect(() => card.current?.showPopover(), []);

  // On the side of the link with more room, at every render, as the log moves.
  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const box = link.getBoundingClientRect();
    const { innerWidth, innerHeight } = window;
    const left = Math.max(8, Math.min(box.left, innerWidth - element.offsetWidth - 8));
    const above = box.top > innerHeight / 2;
    element.style.left = `${left}px`;
    element.style.top = above ? "auto" : `${box.bottom + 4}px`;
    element.style.bottom = above ? `${innerHeight - box.top + 4}px` : "auto";
  });

  return createPortal(
    <div
      ref={card}
      className="chat-preview"
      role="tooltip"
      popover="manual"
      onPointerEnter={stay}
      onPointerLeave={leave}
    >
      {preview?.image && <img src={preview.image} alt="" />}
      <p className="chat-preview-site">{preview?.site ?? new URL(href).hostname}</p>
      {preview?.title && <p className="chat-preview-title">{preview.title}</p>}
      {preview?.description && <p className="chat-preview-text">{preview.description}</p>}
      {preview === undefined && <p className="chat-preview-text">Loading…</p>}
      {preview === null && <p className="chat-preview-text">This link has no preview.</p>}
    </div>,
    document.body,
  );
}

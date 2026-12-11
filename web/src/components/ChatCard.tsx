// The user card: a modal dialog opened from a name or mention in the log, with the user's
// name and badges and their latest messages in the channel. It is a modal `dialog`, which the
// browser closes on Escape; Tab wraps inside it, as the browser would otherwise move on to its
// own controls. It is held by the panel, not by a row, as the row it came from may leave the DOM.
// The data is in web/chat/card.ts, and hiding a user in web/chat/hidden.ts.
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type Card, type CardTarget, cardIdentity, type Lookup } from "../../chat/card.ts";
import { toggleHidden } from "../../chat/hidden.ts";
import { getSettings, subscribeSettings, updateSettings } from "../../chat/settings.ts";
import { type Moderation, ModerationPanel } from "./ChatModerate.tsx";
import { ChatName } from "./ChatName.tsx";

interface Props {
  target: CardTarget;
  lookup: Lookup;
  /** The signed-in account's name; null for a guest. */
  viewer: string | null;
  /** Gives moderators the controls to time out and ban. */
  moderation?: Moderation;
  close: () => void;
}

export function ChatCard({ target, lookup, viewer, moderation, close }: Props) {
  const { hidden } = useSyncExternalStore(subscribeSettings, getSettings);
  const dialog = useRef<HTMLDialogElement>(null);
  const [card, setCard] = useState<Card | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    setCard(null);
    setError("");
    lookup(target).then(
      (found) => current && setCard(found),
      (failure: Error) => current && setError(failure.message),
    );
    return () => {
      current = false;
    };
  }, [lookup, target]);

  // Opens as a modal, and gives the focus back to what had it.
  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    if (element && !element.open) element.showModal();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  const who = cardIdentity(target, card);
  const heading = useId();
  const user = { id: who.userId, name: target.name };
  const isHidden = hidden.some((other) => other.id === user.id);
  // Acting on yourself would leave nothing to read, or is refused, and the service must know
  // the account.
  const others = user.id && viewer?.toLowerCase() !== target.name.toLowerCase();
  return (
    <dialog
      ref={dialog}
      className="chat-card"
      aria-labelledby={heading}
      onClose={close}
      onKeyDown={trapFocus}
    >
      <header>
        <h3 id={heading}>
          <ChatName user={target.name} color={who.color ?? "teal"} badges={who.badges} />
        </h3>
        <button type="button" className="chat-card-close" aria-label="Close" onClick={close}>
          ×
        </button>
      </header>
      {others && (
        <button
          type="button"
          className="btn chat-card-hide"
          onClick={() => updateSettings({ hidden: toggleHidden(hidden, user) })}
        >
          {isHidden ? "Show messages" : "Hide messages"}
        </button>
      )}
      {others && moderation && (
        <ModerationPanel moderation={moderation} userId={user.id} name={target.name} />
      )}
      {error && (
        <p className="chat-card-note" role="alert">
          Could not read their messages: {error}
        </p>
      )}
      {!error && !card && (
        <p className="chat-card-note" role="status">
          Loading…
        </p>
      )}
      {card && card.messages.length === 0 && (
        <p className="chat-card-note" role="status">
          No recent messages from {target.name} in this channel.
        </p>
      )}
      {card && card.messages.length > 0 && (
        <>
          <h4>Latest messages</h4>
          <ol className="chat-card-messages">
            {card.messages.map((message) => (
              <li key={message.id}>
                <time dateTime={new Date(message.received_at_ms).toISOString()}>
                  {new Date(message.received_at_ms).toLocaleTimeString()}
                </time>{" "}
                {message.text}
              </li>
            ))}
          </ol>
        </>
      )}
    </dialog>
  );
}

/** Keeps Tab and Shift+Tab on the dialog's own controls. */
function trapFocus(event: KeyboardEvent<HTMLDialogElement>): void {
  if (event.key !== "Tab") return;
  const controls = [
    ...event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, a[href]"),
  ];
  const [first, last] = [controls[0], controls.at(-1)];
  const active = document.activeElement;
  const [from, to] = event.shiftKey ? [first, last] : [last, first];
  if (!to || (active !== from && event.currentTarget.contains(active))) return;
  event.preventDefault();
  to.focus();
}

/** Which user's card is open, and a way to open one. `open` is stable, for the memoized rows. */
export function useCard(
  lookup: Lookup | undefined,
  viewer: string | null,
  moderation?: Moderation,
): {
  open: (target: CardTarget) => void;
  dialog: ReactNode;
} {
  const [target, setTarget] = useState<CardTarget | null>(null);
  const open = useCallback((next: CardTarget) => setTarget(next), []);
  const close = useCallback(() => setTarget(null), []);
  return {
    open,
    dialog: target && lookup && (
      <ChatCard
        target={target}
        lookup={lookup}
        viewer={viewer}
        moderation={moderation}
        close={close}
      />
    ),
  };
}

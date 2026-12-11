// The sender of a chat message: their role badges and their name in their colour.
import type { CSSProperties } from "react";
import { BADGES, type Identity } from "../../chat/identity.ts";

export function ChatName({
  user,
  color,
  badges,
  onOpen,
}: Identity & { user: string; onOpen?: () => void }) {
  const style = { "--name": `var(--name-${color})` } as CSSProperties;
  return (
    <>
      {badges.map((badge) => (
        <span
          key={badge}
          role="img"
          aria-label={BADGES[badge].label}
          title={BADGES[badge].label}
          className={`chat-badge ${badge}`}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d={BADGES[badge].path} />
          </svg>
        </span>
      ))}
      {onOpen ? (
        <button
          type="button"
          className="chat-user"
          style={style}
          aria-haspopup="dialog"
          onClick={onOpen}
        >
          {user}
        </button>
      ) : (
        <span className="chat-user" style={style}>
          {user}
        </span>
      )}
    </>
  );
}

// The sender of a chat message: their role badges and their name in their colour.
import { BADGES, type Identity } from "../../chat/identity.ts";

export function ChatName({ user, color, badges }: Identity & { user: string }) {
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
      <span className="chat-user" style={{ color: `var(--name-${color})` }}>
        {user}
      </span>
    </>
  );
}

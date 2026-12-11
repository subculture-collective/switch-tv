// The bell in the top bar: the followed channels that are live now, one entry for each live
// session, with a count of those not yet opened. Opening one goes to the watch page and marks it
// read. Shown only to a signed-in viewer.
import "../styles/follow.css";
import { notificationsOf, unreadOf } from "../notifications.ts";
import { useFollows } from "./useFollows.ts";
import { useMenu } from "./useMenu.ts";
import { viewers } from "./watch/ChannelRail.tsx";
import { initial } from "./watch/useLiveChannels.ts";

export function NotificationBell() {
  const [{ status, channels, read }, store] = useFollows();
  const menu = useMenu();
  if (status !== "ready") return null;
  const all = notificationsOf(channels);
  const unread = unreadOf(all, read);
  const seen = new Set(read);
  return (
    <div className="bell" ref={menu.root}>
      <button
        ref={menu.button}
        type="button"
        className="bell-button"
        aria-label={unread.length > 0 ? `Notifications, ${unread.length} unread` : "Notifications"}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        onClick={() => menu.setOpen(!menu.open)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="20" height="20">
          <path
            fill="currentColor"
            d="M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6V11a6 6 0 0 0-4-5.7V4a2 2 0 0 0-4 0v1.3A6 6 0 0 0 6 11v5l-2 2v1h16v-1z"
          />
        </svg>
        {unread.length > 0 && (
          <span className="bell-count" aria-hidden="true">
            {unread.length > 99 ? "99+" : unread.length}
          </span>
        )}
      </button>
      {menu.open && (
        <div className="account-menu bell-menu" role="menu" aria-label="Notifications">
          {all.length === 0 && <p className="quiet bell-empty">No one you follow is live.</p>}
          {all.map(({ key, channel }) => (
            <a
              key={key}
              role="menuitem"
              className="bell-item"
              data-unread={!seen.has(key) || undefined}
              href={`/?${new URLSearchParams({ broadcast: channel.broadcast })}`}
              onClick={() => store.markRead([key])}
            >
              <span className="badge" aria-hidden="true">
                {initial(channel.name)}
              </span>
              <span className="bell-text">
                <span className="bell-title">{channel.name} is live</span>
                <span className="quiet">
                  {[channel.category, viewers(channel.viewers)].filter(Boolean).join(" · ")}
                </span>
              </span>
            </a>
          ))}
          {unread.length > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => store.markRead(all.map((n) => n.key))}
            >
              Mark all as read
            </button>
          )}
        </div>
      )}
    </div>
  );
}

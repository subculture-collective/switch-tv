// The column on the left of the directory and channel pages: Home, Browse, and the channels the
// viewer follows, live first, or the live channels when signed out. Icons alone when collapsed.
// The collapsed choice is kept in this browser. The watch page keeps its own channel rail
// (ChannelRail), so it does not use this.
import { channelPage } from "../channel.ts";
import type { Followed } from "../follows.ts";
import { sideLinks } from "../sidebar.ts";
import "../styles/sidebar.css";
import { useFollows } from "./useFollows.ts";
import { viewers } from "./watch/ChannelRail.tsx";
import { useStored } from "./watch/stored.ts";
import { initial, useLiveChannels } from "./watch/useLiveChannels.ts";

export function SideBar({ current }: { current?: "home" | "directory" }) {
  const [open, setOpen] = useStored("zaal-sidebar-open", true);
  const [follows] = useFollows();
  return (
    <nav className="side" aria-label="Sidebar" data-open={open || undefined}>
      <button
        type="button"
        className="side-toggle"
        aria-expanded={open}
        aria-label={open ? "Collapse the sidebar" : "Expand the sidebar"}
        title={open ? "Collapse" : "Expand"}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d={open ? "M20 5v14M16 12H4m5-5-5 5 5 5" : "M4 5v14M8 12h12m-5-5 5 5-5 5"} />
        </svg>
      </button>
      <ul className="side-list">
        {sideLinks(current).map((link) => (
          <li key={link.label}>
            <a
              href={link.href}
              aria-current={link.current ? "page" : undefined}
              title={open ? undefined : link.label}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d={link.icon} />
              </svg>
              <span className={open ? "side-name" : "sr"}>{link.label}</span>
            </a>
          </li>
        ))}
      </ul>
      {follows.status === "signedOut" && <LiveList open={open} />}
      {follows.status === "ready" && <FollowedList open={open} channels={follows.channels} />}
    </nav>
  );
}

/** The channels live now, for a visitor who is not signed in. */
function LiveList({ open }: { open: boolean }) {
  const channels = useLiveChannels();
  return (
    <>
      <h2 className="side-title">Live channels</h2>
      <ul className="side-list" aria-label="Live channels in the sidebar">
        {channels?.map((channel) => (
          <li key={channel.broadcast}>
            <a
              href={`/?${new URLSearchParams({ broadcast: channel.broadcast })}`}
              title={open ? undefined : `${channel.name}, ${viewers(channel.viewers)}`}
            >
              <span className="side-badge" aria-hidden="true">
                {initial(channel.name)}
              </span>
              <span className={open ? "side-name" : "sr"}>{channel.name}</span>
              {open && <span className="side-viewers">{channel.viewers}</span>}
            </a>
          </li>
        ))}
        {open && channels?.length === 0 && <li className="quiet side-empty">No one is live</li>}
      </ul>
    </>
  );
}

/** The followed channels, live first, each with its live dot, category and viewers. */
function FollowedList({ open, channels }: { open: boolean; channels: Followed[] }) {
  return (
    <>
      <h2 className="side-title">Following</h2>
      <ul className="side-list" aria-label="Followed channels in the sidebar">
        {channels.map((channel) => (
          <li key={channel.broadcast}>
            <a
              href={
                channel.live
                  ? `/?${new URLSearchParams({ broadcast: channel.broadcast })}`
                  : channelPage(channel.broadcast)
              }
              title={
                open
                  ? undefined
                  : `${channel.name}, ${channel.live ? viewers(channel.viewers) : "offline"}`
              }
              data-live={channel.live || undefined}
            >
              <span className="side-badge" aria-hidden="true">
                {initial(channel.name)}
              </span>
              {open ? (
                <span className="side-who">
                  <span className="side-name">{channel.name}</span>
                  {channel.live && channel.category && (
                    <span className="side-category">{channel.category}</span>
                  )}
                </span>
              ) : (
                <span className="sr">{channel.name}</span>
              )}
              {channel.live && (
                <span className={open ? "side-viewers" : "sr"}>
                  <span className="sr">Live, </span>
                  {channel.viewers}
                </span>
              )}
            </a>
          </li>
        ))}
        {open && channels.length === 0 && (
          <li className="quiet side-empty">Follow a channel to see it here</li>
        )}
      </ul>
    </>
  );
}

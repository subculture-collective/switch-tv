// The column of live channels on the left of the watch page: round badges when collapsed, names
// and viewer counts when open.
import type { Channel } from "../Directory.tsx";
import { initial } from "./useLiveChannels.ts";

interface Props {
  channels: Channel[] | undefined;
  open: boolean;
  toggle: () => void;
  /** The broadcast on this page, marked in the list. */
  current: string;
}

export function ChannelRail({ channels, open, toggle, current }: Props) {
  return (
    <nav className="rail" aria-label="Live channels" data-open={open || undefined}>
      <button
        type="button"
        className="rail-toggle"
        aria-expanded={open}
        aria-label={open ? "Collapse the channel list" : "Expand the channel list"}
        title={open ? "Collapse" : "Expand"}
        onClick={toggle}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d={open ? "M20 5v14M16 12H4m5-5-5 5 5 5" : "M4 5v14M8 12h12m-5-5 5 5-5 5"} />
        </svg>
      </button>
      {open && <h2 className="rail-title">Live channels</h2>}
      <ul className="rail-list">
        {channels?.map((channel) => (
          <li key={channel.broadcast}>
            <a
              href={`/?${new URLSearchParams({ broadcast: channel.broadcast })}`}
              aria-current={channel.broadcast === current ? "page" : undefined}
              title={open ? undefined : `${channel.name}, ${viewers(channel.viewers)}`}
            >
              <span className="badge" aria-hidden="true">
                {initial(channel.name)}
              </span>
              <span className={open ? "rail-name" : "sr"}>{channel.name}</span>
              {open && <span className="rail-viewers">{channel.viewers}</span>}
            </a>
          </li>
        ))}
        {open && channels?.length === 0 && <li className="quiet rail-empty">No one is live</li>}
      </ul>
    </nav>
  );
}

export function viewers(count: number): string {
  return `${count} ${count === 1 ? "viewer" : "viewers"}`;
}

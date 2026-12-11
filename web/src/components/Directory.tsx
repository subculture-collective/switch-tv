// Browse: the channels that are live now as cards, with their approximate viewer counts, sorted
// by viewers or by recency (kept in the URL). It asks the control plane again every 2 s; see
// control/README.md. Scrolling to the end of the cards shows more, and so does "Load more".

import { useEffect, useRef, useState } from "react";
import {
  browsePage,
  type Filters,
  filterChannels,
  pageSize,
  parseFilters,
  parseSort,
  type Sort,
  sortChannels,
} from "../browse.ts";
import { categoryPage } from "../category.ts";
import { channelPage } from "../channel.ts";
import { getMature, listable } from "../preferences.ts";
import "../styles/directory.css";
import { BrowseFilters } from "./BrowseFilters.tsx";
import { FollowButton } from "./FollowButton.tsx";
import { Shell } from "./Shell.tsx";

export interface Channel {
  name: string;
  broadcast: string;
  viewers: number;
  /** An ISO 8601 time: when the control plane first saw the stream. */
  started_at?: string;
  /** What the streamer says about the stream; empty when they have not said. */
  title: string;
  category: string;
  tags: string[];
  /** An ISO 639 code, or empty. */
  language: string;
  mature: boolean;
}

const refreshMs = 2000;

interface Listing {
  channels: Channel[];
  status: string;
}

export function Directory() {
  const [listing, setListing] = useState<Listing>({ channels: [], status: "loading" });
  const [sort, setSort] = useState<Sort>(() => parseSort(window.location.search));
  const [filters, setFilters] = useState<Filters>(() => parseFilters(window.location.search));
  const [shown, setShown] = useState(pageSize);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    async function refresh(): Promise<void> {
      try {
        const response = await fetch("/api/directory", {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) throw new Error(`${response.status}`);
        const { channels: all } = (await response.json()) as { channels: Channel[] };
        const channels = listable(all, getMature());
        setListing({
          channels,
          status: channels.length ? `${channels.length} live now` : "no one is live right now",
        });
      } catch {
        if (controller.signal.aborted) return;
        // An old list could show a stream that has ended.
        setListing({ channels: [], status: "cannot load the directory; trying again" });
      }
      timer = setTimeout(refresh, refreshMs);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  const channels = sortChannels(filterChannels(listing.channels, filters), sort);

  function choose(next: Sort, nextFilters: Filters = filters) {
    setSort(next);
    setFilters(nextFilters);
    setShown(pageSize);
    history.replaceState(null, "", browsePage(next, nextFilters));
  }

  return (
    <Shell current="directory" sidebar>
      <h1>Live channels</h1>
      <p>
        <a href="/account.html">Sign in or sign up</a> to chat. Watching needs no account.
      </p>
      <div className="browse-bar">
        <p role="status" className="quiet">
          {listing.channels.length && !channels.length
            ? "no live channel matches the filters"
            : listing.status}
        </p>
        <label className="browse-sort">
          Sort by{" "}
          <select value={sort} onChange={(event) => choose(event.target.value as Sort)}>
            <option value="viewers">Viewers</option>
            <option value="recent">Recent</option>
          </select>
        </label>
      </div>
      <BrowseFilters
        channels={listing.channels}
        filters={filters}
        onChange={(next) => choose(sort, next)}
      />
      <ul className="cards" aria-label="Live channels">
        {channels.slice(0, shown).map((channel) => (
          <Card key={channel.broadcast} channel={channel} />
        ))}
      </ul>
      {channels.length > shown && <LoadMore onMore={() => setShown((n) => n + pageSize)} />}
    </Shell>
  );
}

/** The button at the end of the cards; scrolling it into view presses it. */
function LoadMore({ onMore }: { onMore: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const latest = useRef(onMore);
  latest.current = onMore;
  useEffect(() => {
    const node = button.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) latest.current();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <button ref={button} type="button" className="browse-more" onClick={onMore}>
      Load more
    </button>
  );
}

export function Card({
  // The tags are missing from an older control plane.
  channel: { name, broadcast, viewers, title, category, started_at, tags = [] },
}: {
  channel: Channel;
}) {
  return (
    <li className="card">
      <a className="card-title" href={`/?broadcast=${encodeURIComponent(broadcast)}`}>
        {title || `${name} is live`}
      </a>
      <p className="card-meta">
        <a className="channel" href={channelPage(broadcast)}>
          {name}
        </a>
        {category && (
          <span className="quiet">
            {" · "}
            <a className="category-link" href={categoryPage(category)}>
              {category}
            </a>
          </span>
        )}
      </p>
      {tags.length > 0 && (
        <ul className="card-tags" aria-label="Tags">
          {tags.map((tag) => (
            <li key={tag}>{tag}</li>
          ))}
        </ul>
      )}
      <p className="card-live">
        <span className="live">LIVE</span>{" "}
        <span className="mono quiet">
          {viewers} {viewers === 1 ? "viewer" : "viewers"}
        </span>
      </p>
      <FollowButton
        channel={{ name, broadcast, viewers, title, category, started_at, tags }}
        live
      />
    </li>
  );
}

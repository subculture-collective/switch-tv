// The page of one channel: banner, avatar, name, live status and the actions, then the tabs
// home, videos, clips and about. The tab lives in the URL (?tab=), so a reload or a shared link
// keeps it. The Follow button (#239) joins `channel-actions`; the offline banner (#248) goes above
// the tab panel; the videos, about and clips tabs (#249, #250, #255) replace their panels.

import { type ReactNode, useEffect, useState } from "react";
import { categoryPage } from "../category.ts";
import {
  broadcastOf,
  type ClipSort,
  type ClipView,
  type ClipWindow,
  channelPage,
  clipWindows,
  parseChannelQuery,
  type Tab,
  tabs,
  type VideoSort,
} from "../channel.ts";
import { type ChannelInfo, hasAbout, infoPath } from "../channel-info.ts";
import type { Clip } from "../clips.ts";
import { channelOf } from "../emotes.ts";
import {
  formatDuration,
  formatViews,
  pastBroadcasts,
  type Recording,
  sortRecordings,
  vodPage,
} from "../past.ts";
import "../styles/channel.css";
import { loadViewer } from "../viewer.ts";
import { FollowButton } from "./FollowButton.tsx";
import { Shell } from "./Shell.tsx";
import { About } from "./watch/About.tsx";
import { viewers } from "./watch/ChannelRail.tsx";
import { ReportMenu } from "./watch/ReportMenu.tsx";
import { initial, useLiveChannels } from "./watch/useLiveChannels.ts";

const tabLabels: Record<Tab, string> = {
  home: "Home",
  videos: "Videos",
  clips: "Clips",
  about: "About",
};

export function Channel() {
  const [{ name, tab, sort, clips }, setPlace] = useState(() => parseChannelQuery(location.search));
  useEffect(() => {
    const onPop = () => setPlace(parseChannelQuery(location.search));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const broadcast = broadcastOf(name);
  const channels = useLiveChannels();
  const listed = channels?.find((channel) => channel.broadcast === broadcast);
  const shownName = listed?.name ?? name;

  useEffect(() => {
    document.title = name ? `${shownName} · Zaal` : "Channel · Zaal";
  }, [name, shownName]);

  if (!name) {
    return (
      <Shell>
        <h1>Channel</h1>
        <p>
          No channel was named. <a href="/directory.html">See who is live.</a>
        </p>
      </Shell>
    );
  }

  const go = (next: Tab) => {
    history.pushState(null, "", channelPage(broadcast, next));
    setPlace({ name, tab: next, sort: "recent", clips: { sort: "recent", window: "all" } });
  };

  return (
    <Shell sidebar>
      <div className="channel-page">
        <div className="channel-banner" aria-hidden="true" />
        <header className="channel-head">
          <div className="channel-avatar" aria-hidden="true">
            <span className="badge">{initial(shownName)}</span>
            {listed && <span className="live-tag">LIVE</span>}
          </div>
          <div className="channel-title">
            <h1>{shownName}</h1>
            <p className="channel-meta">
              {listed ? (
                <span className="channel-live" data-testid="channel-live">
                  <strong>LIVE</strong> · {viewers(listed.viewers)}
                </span>
              ) : (
                channels !== undefined && <span className="quiet">Offline</span>
              )}
              <span className="quiet" data-testid="channel-followers">
                — followers
              </span>
            </p>
          </div>
          <div className="channel-actions">
            <FollowButton
              channel={{ ...listed, name: shownName, broadcast }}
              live={listed !== undefined}
            />
            <ShareButton />
            <button
              type="button"
              className="btn"
              disabled
              aria-label="Notifications, coming soon"
              title="Notifications are coming"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
                <path
                  fill="currentColor"
                  d="M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6V11a6 6 0 0 0-4-5.7V4a2 2 0 0 0-4 0v1.3A6 6 0 0 0 6 11v5l-2 2v1h16v-1z"
                />
              </svg>
            </button>
          </div>
        </header>
        <nav className="channel-tabs" aria-label="Channel">
          {tabs.map((id) => (
            <a
              key={id}
              href={channelPage(broadcast, id)}
              aria-current={id === tab ? "page" : undefined}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                event.preventDefault();
                go(id);
              }}
            >
              {tabLabels[id]}
            </a>
          ))}
        </nav>
        <section className="channel-panel" aria-label={tabLabels[tab]}>
          {tab === "home" && (
            <Home
              broadcast={broadcast}
              name={shownName}
              live={listed !== undefined}
              offline={channels !== undefined && listed === undefined}
            />
          )}
          {tab === "videos" && (
            <VideosTab
              broadcast={broadcast}
              sort={sort}
              onSort={(next) => {
                history.pushState(null, "", channelPage(broadcast, "videos", next));
                setPlace({ name, tab, sort: next, clips });
              }}
            />
          )}
          {tab === "clips" && (
            <ClipsTab
              filter={{ channel: broadcast }}
              href={(next) => channelPage(broadcast, "clips", "recent", next)}
              view={clips}
              onView={(next) => {
                history.pushState(null, "", channelPage(broadcast, "clips", sort, next));
                setPlace({ name, tab, sort, clips: next });
              }}
            />
          )}
          {tab === "about" && <AboutTab name={name} shownName={shownName} />}
        </section>
      </div>
    </Shell>
  );
}

/** The about tab: the streamer's bio, links and panels, or a line saying there are none. */
function AboutTab({ name, shownName }: { name: string; shownName: string }) {
  const state = useLoaded<ChannelInfo>(async (signal) => {
    const response = await fetch(infoPath(name), { signal });
    if (!response.ok) throw new Error(`info: ${response.status}`);
    return [(await response.json()) as ChannelInfo];
  }, name);
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    let current = true;
    loadViewer().then((user) => {
      if (current) setOwner(user !== null && channelOf(user.name) === name);
    });
    return () => {
      current = false;
    };
  }, [name]);
  return (
    <List state={state} empty="">
      {([info]) =>
        hasAbout(info) ? (
          <About name={shownName} info={info} />
        ) : (
          <p className="quiet" data-testid="about-empty">
            {shownName} has not written a bio yet.{" "}
            {owner && <a href="/account.html">Add one on your account page.</a>}
          </p>
        )
      }
    </List>
  );
}

function Home({
  broadcast,
  name,
  live,
  offline,
}: {
  broadcast: string;
  name: string;
  live: boolean;
  offline: boolean;
}) {
  return (
    <>
      {offline && <OfflineBanner broadcast={broadcast} name={name} />}
      {live && (
        <p>
          <a className="btn fill" href={`/?broadcast=${encodeURIComponent(broadcast)}`}>
            Watch live
          </a>
        </p>
      )}
      <h2>Recent videos</h2>
      <Videos broadcast={broadcast} limit={4} />
    </>
  );
}

/** The home tab of a channel that is not live: its last broadcast, or that it never streamed. */
function OfflineBanner({ broadcast, name }: { broadcast: string; name: string }) {
  const state = useLoaded<Recording>(
    async () => sortRecordings((await pastBroadcasts(broadcast)) ?? [], "recent").slice(0, 1),
    broadcast,
  );
  if (state.kind !== "ready") return null;
  const last = state.items[0];
  const when = last?.started_at ? new Date(last.started_at).toLocaleString() : "earlier";
  return (
    <div className="channel-offline" data-testid="channel-offline">
      <p>
        <strong>{name} is offline.</strong>{" "}
        {last
          ? `Last streamed ${when}, ${formatDuration(last.duration_ms)}.`
          : `${name} has not streamed yet.`}
      </p>
      {last ? (
        <a className="btn fill" href={vodPage(broadcast, last.id)}>
          Watch the last broadcast
        </a>
      ) : (
        <button type="button" className="btn" disabled title="Following is coming">
          Follow
        </button>
      )}
    </div>
  );
}

type Loaded<T> = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; items: T[] };

export function useLoaded<T>(load: (signal: AbortSignal) => Promise<T[]>, key: string): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ kind: "loading" });
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `load`.
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    load(controller.signal).then(
      (items) => setState({ kind: "ready", items }),
      () => {
        if (!controller.signal.aborted) setState({ kind: "failed" });
      },
    );
    return () => controller.abort();
  }, [key]);
  return state;
}

export function List<T>({
  state,
  empty,
  children,
}: {
  state: Loaded<T>;
  empty: string;
  children: (items: T[]) => ReactNode;
}) {
  if (state.kind === "loading") return <p className="quiet">Loading…</p>;
  if (state.kind === "failed") return <p className="quiet">Cannot load this list right now.</p>;
  if (state.items.length === 0) return <p className="quiet">{empty}</p>;
  return <>{children(state.items)}</>;
}

const sortLabels: Record<VideoSort, string> = { recent: "Recent", popular: "Popular" };

/** The videos tab: past broadcasts, sorted recent or popular, the sort kept in the address. */
function VideosTab({
  broadcast,
  sort,
  onSort,
}: {
  broadcast: string;
  sort: VideoSort;
  onSort: (sort: VideoSort) => void;
}) {
  return (
    <>
      <nav className="channel-sort" aria-label="Sort videos">
        {(Object.keys(sortLabels) as VideoSort[]).map((id) => (
          <a
            key={id}
            href={channelPage(broadcast, "videos", id)}
            aria-current={id === sort ? "true" : undefined}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
              event.preventDefault();
              onSort(id);
            }}
          >
            {sortLabels[id]}
          </a>
        ))}
      </nav>
      <Videos broadcast={broadcast} sort={sort} />
    </>
  );
}

function Videos({
  broadcast,
  limit,
  sort = "recent",
}: {
  broadcast: string;
  limit?: number;
  sort?: VideoSort;
}) {
  const state = useLoaded<Recording>(
    async () => sortRecordings((await pastBroadcasts(broadcast)) ?? [], sort).slice(0, limit),
    `${broadcast}/${limit}/${sort}`,
  );
  return (
    <List state={state} empty="No past broadcasts yet.">
      {(recordings) => (
        <ul className="channel-list">
          {recordings.map((recording) => {
            const when = recording.started_at
              ? new Date(recording.started_at).toLocaleString()
              : "Past broadcast";
            return (
              <li key={recording.id} className="channel-video">
                <a
                  href={vodPage(broadcast, recording.id)}
                  title={recording.title ? when : undefined}
                >
                  {recording.title || when}
                </a>
                <span className="mono quiet duration">{formatDuration(recording.duration_ms)}</span>
                <span className="quiet category">
                  {recording.category && (
                    <a className="category-link" href={categoryPage(recording.category)}>
                      {recording.category}
                    </a>
                  )}
                </span>
                <span className="quiet views">{formatViews(recording.views ?? 0)}</span>
                <ReportMenu
                  target={{ type: "broadcast", id: `${broadcast}/${recording.id}` }}
                  subject={`the broadcast of ${when}`}
                />
              </li>
            );
          })}
        </ul>
      )}
    </List>
  );
}

const clipSortLabels: Record<ClipSort, string> = { top: "Top", recent: "Recent" };
const windowLabels: Record<ClipWindow, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  all: "All time",
};

/**
 * The clips tab: clips sorted top or recent within a time window, kept in the address. `filter` is
 * what /api/clips is asked for (a channel or a category) and `href` the address of a view.
 */
export function ClipsTab({
  filter,
  href,
  view,
  onView,
}: {
  filter: Record<string, string>;
  href: (view: ClipView) => string;
  view: ClipView;
  onView: (view: ClipView) => void;
}) {
  const link = (label: string, next: ClipView, current: boolean) => (
    <a
      key={label}
      href={href(next)}
      aria-current={current ? "true" : undefined}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        onView(next);
      }}
    >
      {label}
    </a>
  );
  return (
    <>
      <nav className="channel-sort" aria-label="Sort clips">
        {(Object.keys(clipSortLabels) as ClipSort[]).map((id) =>
          link(clipSortLabels[id], { ...view, sort: id }, id === view.sort),
        )}
      </nav>
      <nav className="channel-sort" aria-label="Clips from">
        {clipWindows.map((id) =>
          link(windowLabels[id], { ...view, window: id }, id === view.window),
        )}
      </nav>
      <Clips filter={filter} view={view} />
    </>
  );
}

function Clips({ filter, view }: { filter: Record<string, string>; view: ClipView }) {
  const state = useLoaded<Clip>(
    async (signal) => {
      const query = new URLSearchParams({
        ...filter,
        sort: view.sort,
        window: view.window,
        limit: "20",
      });
      const response = await fetch(`/api/clips?${query}`, { signal });
      if (!response.ok) throw new Error(`clips: ${response.status}`);
      return ((await response.json()) as { clips: Clip[] }).clips;
    },
    `${JSON.stringify(filter)}/${view.sort}/${view.window}`,
  );
  return (
    <List state={state} empty="No clips yet.">
      {(clips) => (
        <ul className="channel-list">
          {clips.map((clip) => (
            <li key={clip.id}>
              <a href={clip.page}>
                {clip.title ? `${clip.title} by ${clip.by}` : `Clip by ${clip.by}`},{" "}
                {new Date(clip.created_at).toLocaleDateString()}
              </a>{" "}
              <span className="mono quiet">{formatDuration(clip.duration_ms)}</span>
            </li>
          ))}
        </ul>
      )}
    </List>
  );
}

function ShareButton() {
  const [copied, setCopied] = useState(false);
  const share = () => {
    void navigator.clipboard?.writeText(location.href).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <button type="button" className="btn" onClick={share}>
      {copied ? "Link copied" : "Share"}
    </button>
  );
}

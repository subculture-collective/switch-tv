// The page of one channel: banner, avatar, name, live status and the actions, then the tabs
// home, videos, clips and about. The tab lives in the URL (?tab=), so a reload or a shared link
// keeps it. The Follow button (#239) joins `channel-actions`; the offline banner (#248) goes above
// the tab panel; the videos, about and clips tabs (#249, #250, #255) replace their panels.

import { type ReactNode, useEffect, useState } from "react";
import { broadcastOf, channelPage, parseChannelQuery, type Tab, tabs } from "../channel.ts";
import type { Clip } from "../clips.ts";
import { formatDuration, pastBroadcasts, type Recording, vodPage } from "../past.ts";
import "../styles/channel.css";
import { Shell } from "./Shell.tsx";
import { viewers } from "./watch/ChannelRail.tsx";
import { initial, useLiveChannels } from "./watch/useLiveChannels.ts";

const tabLabels: Record<Tab, string> = {
  home: "Home",
  videos: "Videos",
  clips: "Clips",
  about: "About",
};

export function Channel() {
  const [{ name, tab }, setPlace] = useState(() => parseChannelQuery(location.search));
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
    setPlace({ name, tab: next });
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
          {tab === "home" && <Home broadcast={broadcast} live={listed !== undefined} />}
          {tab === "videos" && <Videos broadcast={broadcast} />}
          {tab === "clips" && <Clips broadcast={broadcast} />}
          {tab === "about" && <p className="quiet">About this channel is coming.</p>}
        </section>
      </div>
    </Shell>
  );
}

function Home({ broadcast, live }: { broadcast: string; live: boolean }) {
  return (
    <>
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

type Loaded<T> = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; items: T[] };

function useLoaded<T>(load: (signal: AbortSignal) => Promise<T[]>, key: string): Loaded<T> {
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

function List<T>({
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

function Videos({ broadcast, limit }: { broadcast: string; limit?: number }) {
  const state = useLoaded<Recording>(
    async () => ((await pastBroadcasts(broadcast)) ?? []).slice(0, limit),
    `${broadcast}/${limit}`,
  );
  return (
    <List state={state} empty="No past broadcasts yet.">
      {(recordings) => (
        <ul className="channel-list">
          {recordings.map((recording) => (
            <li key={recording.id}>
              <a href={vodPage(broadcast, recording.id)}>
                {recording.started_at
                  ? new Date(recording.started_at).toLocaleString()
                  : "Past broadcast"}
              </a>{" "}
              <span className="mono quiet">{formatDuration(recording.duration_ms)}</span>
            </li>
          ))}
        </ul>
      )}
    </List>
  );
}

function Clips({ broadcast }: { broadcast: string }) {
  const state = useLoaded<Clip>(async (signal) => {
    const query = new URLSearchParams({ channel: broadcast, sort: "recent", limit: "20" });
    const response = await fetch(`/api/clips?${query}`, { signal });
    if (!response.ok) throw new Error(`clips: ${response.status}`);
    return ((await response.json()) as { clips: Clip[] }).clips;
  }, broadcast);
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

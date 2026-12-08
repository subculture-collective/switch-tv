// The address of a channel's page: channel.html?name=<channel>&tab=<tab>. The channel is the
// broadcast name without its ".hang" ending, so `alice.hang` is channel `alice`.

export const tabs = ["home", "videos", "clips", "about"] as const;
export type Tab = (typeof tabs)[number];
export type VideoSort = "recent" | "popular";
export type ClipSort = "recent" | "top";
export const clipWindows = ["all", "24h", "7d", "30d"] as const;
export type ClipWindow = (typeof clipWindows)[number];
/** How the clips tab lists clips; the default is recent, of all time. */
export type ClipView = { sort: ClipSort; window: ClipWindow };

/** The channel name of a broadcast: `alice.hang` is `alice`. */
export function channelOf(broadcast: string): string {
  return broadcast.replace(/\.hang$/, "");
}

/** The broadcast a channel streams on. */
export function broadcastOf(channel: string): string {
  return `${channel.toLowerCase()}.hang`;
}

/**
 * The page of a channel, optionally on one tab; home is the default and is left out. The videos
 * tab keeps its sort too, unless it is the default, recent.
 */
export function channelPage(
  broadcast: string,
  tab: Tab = "home",
  sort: VideoSort = "recent",
  clips: ClipView = { sort: "recent", window: "all" },
): string {
  const query = new URLSearchParams({ name: channelOf(broadcast) });
  if (tab !== "home") query.set("tab", tab);
  if (tab === "videos" && sort === "popular") query.set("sort", sort);
  if (tab === "clips") clipViewQuery(query, clips);
  return `/channel.html?${query}`;
}

/** Reads the channel, tab and video sort from a query string; unknown ones are home and recent. */
export function parseChannelQuery(search: string): {
  name: string;
  tab: Tab;
  sort: VideoSort;
  clips: ClipView;
} {
  const query = new URLSearchParams(search);
  const tab = query.get("tab");
  return {
    name: (query.get("name") ?? "").trim(),
    tab: (tabs as readonly string[]).includes(tab ?? "") ? (tab as Tab) : "home",
    sort: query.get("sort") === "popular" ? "popular" : "recent",
    clips: parseClipView(search),
  };
}

/** Where a clips tab starts without a choice in the address: the channel page's default. */
export const channelClips: ClipView = { sort: "recent", window: "all" };

/** Reads the clips tab's sort and time window from a query string; unknown ones are `fallback`. */
export function parseClipView(search: string, fallback: ClipView = channelClips): ClipView {
  const query = new URLSearchParams(search);
  const sort = query.get("sort");
  return {
    sort: sort === "top" || sort === "recent" ? sort : fallback.sort,
    window: clipWindows.find((id) => id === query.get("window")) ?? fallback.window,
  };
}

/** Adds a clips view to an address's query; what equals `fallback` is left out. */
export function clipViewQuery(
  query: URLSearchParams,
  clips: ClipView,
  fallback: ClipView = channelClips,
): void {
  if (clips.sort !== fallback.sort) query.set("sort", clips.sort);
  if (clips.window !== fallback.window) query.set("window", clips.window);
}

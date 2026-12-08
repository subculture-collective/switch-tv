// The address of a channel's page: channel.html?name=<channel>&tab=<tab>. The channel is the
// broadcast name without its ".hang" ending, so `alice.hang` is channel `alice`.

export const tabs = ["home", "videos", "clips", "about"] as const;
export type Tab = (typeof tabs)[number];

/** The channel name of a broadcast: `alice.hang` is `alice`. */
export function channelOf(broadcast: string): string {
  return broadcast.replace(/\.hang$/, "");
}

/** The broadcast a channel streams on. */
export function broadcastOf(channel: string): string {
  return `${channel.toLowerCase()}.hang`;
}

/** The page of a channel, optionally on one tab; home is the default and is left out. */
export function channelPage(broadcast: string, tab: Tab = "home"): string {
  const query = new URLSearchParams({ name: channelOf(broadcast) });
  if (tab !== "home") query.set("tab", tab);
  return `/channel.html?${query}`;
}

/** Reads the channel and tab from a query string; an unknown tab is home. */
export function parseChannelQuery(search: string): { name: string; tab: Tab } {
  const query = new URLSearchParams(search);
  const tab = query.get("tab");
  return {
    name: (query.get("name") ?? "").trim(),
    tab: (tabs as readonly string[]).includes(tab ?? "") ? (tab as Tab) : "home",
  };
}

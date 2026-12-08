// What the search page shows: the tabs, the groups of GET /api/search (see control/README.md),
// and the related searches offered when a term finds nothing.

import { categoryPage } from "./category.ts";
import { channelPage } from "./channel.ts";

export const tabs = ["all", "channels", "live", "videos", "clips", "categories"] as const;
export type Tab = (typeof tabs)[number];

/** Results shown per group on the All tab before "Show more". */
export const previewSize = 3;

export interface SearchResults {
  query: string;
  suggestions: string[];
  channels: { name: string; broadcast: string; live: boolean; viewers: number }[];
  live: { name: string; broadcast: string; viewers: number; mature?: boolean }[];
  /** channels and viewers count what is live in the category now; absent from an older server. */
  categories: { name: string; slug: string; channels?: number; viewers?: number }[];
  clips: { id: string; broadcast: string; by: string; duration_ms: number; page: string }[];
}

export interface Hit {
  key: string;
  label: string;
  href: string;
  note: string;
}

export type Group = "channels" | "live" | "clips" | "categories";

/** Reads the term and tab from a query string; an unknown tab is All. */
export function parseSearchQuery(search: string): { term: string; tab: Tab } {
  const query = new URLSearchParams(search);
  const tab = query.get("tab");
  return {
    term: (query.get("q") ?? "").trim(),
    tab: (tabs as readonly string[]).includes(tab ?? "") ? (tab as Tab) : "all",
  };
}

/** The page address of a term, optionally on one tab; All is the default and is left out. */
export function searchPage(term: string, tab: Tab = "all"): string {
  const query = new URLSearchParams({ q: term });
  if (tab !== "all") query.set("tab", tab);
  return `/search.html?${query}`;
}

function viewers(n: number): string {
  return `${n} ${n === 1 ? "viewer" : "viewers"}`;
}

function minutes(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Leaves mature streams out for a viewer who chose to hide them (#264): they leave the live
 * group, and their channel stays listed but no longer shows as live. */
export function withoutMature(results: SearchResults, hide: boolean): SearchResults {
  if (!hide) return results;
  const hidden = new Set(results.live.filter((s) => s.mature).map((s) => s.broadcast));
  if (hidden.size === 0) return results;
  return {
    ...results,
    live: results.live.filter((s) => !s.mature),
    channels: results.channels.map((c) =>
      hidden.has(c.broadcast) ? { ...c, live: false, viewers: 0 } : c,
    ),
  };
}

/** The hits of each group, in the order the page lists them. */
export function hits(results: SearchResults): Record<Group, Hit[]> {
  return {
    channels: results.channels.map((c) => ({
      key: c.broadcast,
      label: c.name,
      href: channelPage(c.broadcast),
      note: c.live ? `live, ${viewers(c.viewers)}` : "",
    })),
    live: results.live.map((c) => ({
      key: c.broadcast,
      label: c.name,
      href: `/?broadcast=${encodeURIComponent(c.broadcast)}`,
      note: viewers(c.viewers),
    })),
    clips: results.clips.map((c) => ({
      key: c.id,
      label: `Clip of ${c.broadcast.replace(/\.hang$/, "")} by ${c.by}`,
      href: c.page,
      note: minutes(c.duration_ms),
    })),
    categories: results.categories.map((c) => ({
      key: c.slug,
      label: c.name,
      href: categoryPage(c.slug),
      note: c.channels ? `${c.channels} live, ${viewers(c.viewers ?? 0)}` : "",
    })),
  };
}

/** Whether nothing matched. A one-character term only answers suggestions, which are not results. */
export function isEmpty(results: SearchResults): boolean {
  return (
    !results.channels.length &&
    !results.live.length &&
    !results.clips.length &&
    !results.categories.length
  );
}

/**
 * Other terms to try when a term has few matches: the API's suggestions, the term without its
 * last character, then the channels that are live now. Never the term itself.
 */
export function relatedSearches(
  term: string,
  suggestions: string[],
  liveNames: string[],
): string[] {
  const candidates = [...suggestions];
  if (term.length > 2) candidates.push(term.slice(0, -1));
  candidates.push(...liveNames);
  const seen = new Set([term.toLowerCase()]);
  const related: string[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.toLowerCase())) continue;
    seen.add(candidate.toLowerCase());
    related.push(candidate);
  }
  return related.slice(0, 5);
}

/** The first result in page order, which Enter opens. */
export function firstHit(results: SearchResults): Hit | undefined {
  const groups = hits(results);
  return groups.channels[0] ?? groups.live[0] ?? groups.clips[0] ?? groups.categories[0];
}

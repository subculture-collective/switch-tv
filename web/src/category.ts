// The address of a category's page: category.html?name=<slug>&tab=<tab>. The slug is the key
// controld goes by (GET /api/categories), so "Just Chatting" and "just-chatting" are one page.

import { type ClipView, clipViewQuery } from "./channel.ts";

export const tabs = ["live", "videos", "clips"] as const;
export type Tab = (typeof tabs)[number];

/** A category's slug as controld makes it: lower case, spaces and hyphens as one hyphen. */
export function categorySlug(category: string): string {
  return category.replaceAll("-", " ").split(/\s+/).filter(Boolean).join("-").toLowerCase();
}

/** The page of a category, optionally on one tab; live is the default and is left out. */
export function categoryPage(
  category: string,
  tab: Tab = "live",
  sort?: string,
  clips?: ClipView,
): string {
  const query = new URLSearchParams({ name: categorySlug(category) });
  if (tab !== "live") query.set("tab", tab);
  if (tab === "clips" && clips) clipViewQuery(query, clips);
  if (tab === "live" && sort && sort !== "viewers") query.set("sort", sort);
  return `/category.html?${query}`;
}

/** Reads the category slug and tab from a query string; an unknown tab is live. */
export function parseCategoryQuery(search: string): { slug: string; tab: Tab } {
  const query = new URLSearchParams(search);
  const tab = query.get("tab");
  return {
    slug: categorySlug(query.get("name") ?? ""),
    tab: (tabs as readonly string[]).includes(tab ?? "") ? (tab as Tab) : "live",
  };
}

// What the browse page shows: live channels sorted by viewers or recency, in pages of cards that
// grow as the viewer scrolls. The sort is kept in the URL as ?sort=.

export const sorts = ["viewers", "recent"] as const;
export type Sort = (typeof sorts)[number];

/** Cards shown at first, and added by each scroll to the end or press of "Load more". */
export const pageSize = 24;

interface Sortable {
  broadcast: string;
  viewers: number;
  /** An ISO 8601 time; missing from an older control plane. */
  started_at?: string;
}

/** Reads the sort from a query string; viewers is the default, and an unknown sort is viewers. */
export function parseSort(search: string): Sort {
  const sort = new URLSearchParams(search).get("sort");
  return (sorts as readonly string[]).includes(sort ?? "") ? (sort as Sort) : "viewers";
}

/** The page address of a sort; viewers is the default and is left out. */
export function browsePage(sort: Sort): string {
  return sort === "viewers" ? "/directory.html" : `/directory.html?sort=${sort}`;
}

function startedAt(channel: Sortable): number {
  const time = Date.parse(channel.started_at ?? "");
  return Number.isNaN(time) ? 0 : time;
}

/** The channels most watched first, or newest stream first; ties go by broadcast. */
export function sortChannels<T extends Sortable>(channels: T[], sort: Sort): T[] {
  return channels.toSorted((a, b) => {
    const order = sort === "recent" ? startedAt(b) - startedAt(a) : b.viewers - a.viewers;
    return order || (a.broadcast < b.broadcast ? -1 : a.broadcast > b.broadcast ? 1 : 0);
  });
}

// What the viewer follows (#235): the list from GET /api/follows, its order, and the plain logic
// the follow store (follow-store.ts) and the pages share. No React and no network here.

/** A followed channel, as GET /api/follows lists it; see control/README.md. */
export interface Followed {
  name: string;
  broadcast: string;
  live: boolean;
  viewers: number;
  /** An ISO 8601 time: when the directory first saw the stream; null when offline. */
  started_at: string | null;
  /** When an offline channel's newest known recording began; null if live or unknown. */
  last_live_at: string | null;
  title: string;
  category: string;
  tags: string[];
  language: string;
  mature: boolean;
  /** Whether the bell announces this channel going live; the viewer's choice, on at first. */
  notify: boolean;
}

/** What a page knows of a channel it offers to follow; the list fills in the rest. */
export type Seed = Pick<Followed, "name" | "broadcast"> & Partial<Followed>;

/** The entry a new follow adds before the server's list says more; unknown fields keep their defaults. */
export function followedOf(seed: Seed): Followed {
  const known = Object.fromEntries(Object.entries(seed).filter(([, value]) => value !== undefined));
  return {
    live: false,
    viewers: 0,
    started_at: null,
    last_live_at: null,
    title: "",
    category: "",
    tags: [],
    language: "",
    mature: false,
    notify: true,
    ...known,
    name: seed.name,
    broadcast: seed.broadcast,
  };
}

const time = (iso: string | null) => (iso ? Date.parse(iso) : 0);

/** Live channels first, the most watched first, then the most recently live; as the server sorts. */
export function sortFollowed(channels: Followed[]): Followed[] {
  return [...channels].sort(
    (a, b) =>
      Number(b.live) - Number(a.live) ||
      b.viewers - a.viewers ||
      time(b.last_live_at) - time(a.last_live_at) ||
      a.broadcast.localeCompare(b.broadcast),
  );
}

export function isFollowing(channels: Followed[], broadcast: string): boolean {
  return channels.some((channel) => channel.broadcast === broadcast);
}

/** The live channels to recommend: those the viewer does not follow, without their own. */
export function recommended<T extends { broadcast: string }>(
  live: T[],
  followed: Followed[],
  own?: string,
): T[] {
  return live.filter(({ broadcast }) => broadcast !== own && !isFollowing(followed, broadcast));
}

/** The list with this channel in it, in order; a channel already there is kept as it is. */
export function withFollow(channels: Followed[], channel: Followed): Followed[] {
  return isFollowing(channels, channel.broadcast) ? channels : sortFollowed([...channels, channel]);
}

export function withoutFollow(channels: Followed[], broadcast: string): Followed[] {
  return channels.filter((channel) => channel.broadcast !== broadcast);
}

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "Last live 3 days ago" for an offline channel; null when no recording is known. */
export function lastLiveText(iso: string | null, now: number): string {
  if (!iso) return "No past broadcast known";
  const ago = Math.max(0, now - Date.parse(iso));
  const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [unit, size] of units) {
    if (ago >= size) return `Last live ${formatter.format(-Math.floor(ago / size), unit)}`;
  }
  return "Last live just now";
}

// A Follow click while signed out is kept in this browser across the sign-in, which may end in
// another tab (the email link), and applied when the viewer is back on the page they left.

/** The click that waits for a sign-in. */
export interface Pending {
  broadcast: string;
  name: string;
  /** Where the viewer was, path and query. */
  path: string;
  /** Milliseconds since the epoch. */
  at: number;
}

/** How long a click waits; the email link lasts a day, but a follow should not surprise anyone. */
export const pendingMs = 60 * 60 * 1000;

/** The path if it stays on this site, else undefined: "//host", "/\host" and "/.//host" leave it. */
export function sameOriginPath(path: unknown, origin: string): string | undefined {
  if (typeof path !== "string" || !path.startsWith("/")) return undefined;
  try {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.pathname.startsWith("//")) return undefined;
    return url.pathname + url.search;
  } catch {
    return undefined;
  }
}

/** The stored click, if it is whole, recent and ends on this site; else undefined. */
export function parsePending(raw: string | null, now: number, origin: string): Pending | undefined {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<Pending>;
    const path = sameOriginPath(value.path, origin);
    if (
      !path ||
      typeof value.broadcast !== "string" ||
      typeof value.name !== "string" ||
      typeof value.at !== "number" ||
      now - value.at > pendingMs ||
      value.at > now
    ) {
      return undefined;
    }
    return { broadcast: value.broadcast, name: value.name, path, at: value.at };
  } catch {
    return undefined;
  }
}

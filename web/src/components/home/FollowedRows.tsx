// What a signed-in viewer's home page adds: the followed channels that are live, and the recent
// clips of the followed channels. Someone who follows no one yet is offered the live categories
// to look in.

import { sortChannels } from "../../browse.ts";
import { categoryPage } from "../../category.ts";
import type { Clip } from "../../clips.ts";
import type { Followed } from "../../follows.ts";
import { getMature, listable } from "../../preferences.ts";
import { useLoaded } from "../Channel.tsx";
import { Card } from "../Directory.tsx";
import { ClipCard } from "./PastRows.tsx";
import { Row } from "./Row.tsx";

const shown = 8;
/** The most channels GET /api/clips takes at once. */
const maxChannels = 100;

export function FollowedRow({ channels }: { channels: Followed[] }) {
  if (channels.length === 0) return <FirstFollow />;
  const live = listable(
    channels.filter((channel) => channel.live),
    getMature(),
  );
  return (
    <Row
      id="home-followed"
      title="Followed channels"
      state={{ kind: "ready", items: live }}
      empty="None of the channels you follow is live right now."
      more={<a href="/following.html">All followed</a>}
    >
      {(items) =>
        sortChannels(
          items.map((channel) => ({ ...channel, started_at: channel.started_at ?? undefined })),
          "viewers",
        )
          .slice(0, shown)
          .map((channel) => <Card key={channel.broadcast} channel={channel} />)
      }
    </Row>
  );
}

interface Category {
  name: string;
  slug: string;
}

function FirstFollow() {
  const state = useLoaded<Category>(async (signal) => {
    const response = await fetch("/api/categories", { signal });
    if (!response.ok) throw new Error(`categories: ${response.status}`);
    return ((await response.json()) as { categories: Category[] }).categories.slice(0, shown);
  }, "categories");
  const categories = state.kind === "ready" ? state.items : [];
  return (
    <section className="home-row" aria-labelledby="home-followed">
      <div className="home-row-head">
        <h2 id="home-followed">Followed channels</h2>
      </div>
      <p>
        You do not follow any channels yet. Press Follow on a channel, and it shows here when it is
        live.
        {categories.length > 0 && " These categories have live channels:"}
      </p>
      {categories.length > 0 && (
        <ul className="home-categories" aria-label="Live categories">
          {categories.map(({ name, slug }) => (
            <li key={slug}>
              <a href={categoryPage(name)}>{name}</a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The newest clips of the followed channels; no row at all when there are none. */
export function FollowedClipsRow({ channels }: { channels: Followed[] }) {
  // In the order of their names, so that a channel going live does not load the clips again.
  const broadcasts = channels
    .slice(0, maxChannels)
    .map(({ broadcast }) => broadcast)
    .sort();
  const state = useLoaded<Clip>(async (signal) => {
    if (broadcasts.length === 0) return [];
    const query = new URLSearchParams({ sort: "recent", window: "30d", limit: String(shown) });
    for (const broadcast of broadcasts) query.append("channel", broadcast);
    const response = await fetch(`/api/clips?${query}`, { signal });
    if (!response.ok) throw new Error(`clips: ${response.status}`);
    return ((await response.json()) as { clips: Clip[] }).clips;
  }, broadcasts.join());
  if (state.kind !== "failed" && (state.kind === "loading" || state.items.length === 0)) {
    return null;
  }
  return (
    <Row
      id="home-followed-clips"
      title="Clips from channels you follow"
      state={state}
      failed="Cannot load these clips right now."
    >
      {(clips) => clips.map((clip) => <ClipCard key={clip.id} clip={clip} />)}
    </Row>
  );
}

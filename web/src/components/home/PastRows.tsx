// The recent recordings and the top clips of every channel, as rows of cards. The API does not say
// which streams are mature, so these are not hidden for a viewer who hides mature streams, as on a
// category page.

import { categoryPage } from "../../category.ts";
import { channelOf, channelPage } from "../../channel.ts";
import { type Clip, clipTitle } from "../../clips.ts";
import { formatDuration, formatViews, type Recording, vodPage } from "../../past.ts";
import { useLoaded } from "../Channel.tsx";
import { Row } from "./Row.tsx";

const shown = 8;

interface Past extends Recording {
  broadcast: string;
}

/** What a card says under its title: the channel, its category and the figures. */
function Meta({
  broadcast,
  category,
  duration_ms,
  views = 0,
}: {
  broadcast: string;
  category?: string;
  duration_ms: number;
  views?: number;
}) {
  return (
    <>
      <p className="card-meta">
        <a className="channel" href={channelPage(broadcast)}>
          {channelOf(broadcast)}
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
      <p className="card-live mono quiet">
        {formatDuration(duration_ms)} · {formatViews(views)}
      </p>
    </>
  );
}

export function RecordingsRow() {
  const state = useLoaded<Past>(async (signal) => {
    const response = await fetch("/api/vods", { signal });
    // Without a bucket the server keeps no recordings.
    if (response.status === 503) return [];
    if (!response.ok) throw new Error(`recordings: ${response.status}`);
    return ((await response.json()) as { recordings: Past[] }).recordings.slice(0, shown);
  }, "recordings");
  return (
    <Row
      id="home-recordings"
      title="Recent recordings"
      state={state}
      empty="No recordings yet."
      failed="Cannot load the recordings right now."
    >
      {(recordings) =>
        recordings.map((recording) => (
          <li key={`${recording.broadcast}/${recording.id}`} className="card">
            <a className="card-title" href={vodPage(recording.broadcast, recording.id)}>
              {recording.title ||
                (recording.started_at
                  ? new Date(recording.started_at).toLocaleString()
                  : "Past broadcast")}
            </a>
            <Meta {...recording} />
          </li>
        ))
      }
    </Row>
  );
}

export function ClipCard({ clip }: { clip: Clip }) {
  return (
    <li className="card">
      <a className="card-title" href={clip.page}>
        {clipTitle(clip)}
      </a>
      <Meta {...clip} />
    </li>
  );
}

export function ClipsRow() {
  const state = useLoaded<Clip>(async (signal) => {
    const query = new URLSearchParams({ sort: "top", window: "30d", limit: String(shown) });
    const response = await fetch(`/api/clips?${query}`, { signal });
    if (!response.ok) throw new Error(`clips: ${response.status}`);
    return ((await response.json()) as { clips: Clip[] }).clips;
  }, "clips");
  return (
    <Row
      id="home-clips"
      title="Top clips"
      state={state}
      empty="No clips in the last 30 days."
      failed="Cannot load the clips right now."
    >
      {(clips) => clips.map((clip) => <ClipCard key={clip.id} clip={clip} />)}
    </Row>
  );
}

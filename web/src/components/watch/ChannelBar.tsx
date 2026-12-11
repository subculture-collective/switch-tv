// The channel's row under the video: its avatar with LIVE, its name, the stream's title, category
// and tags, live viewers, how long it has been live and the player's status, then the front row,
// clipping and sharing.
import { type ReactNode, useEffect, useState } from "react";
import { categoryPage } from "../../category.ts";
import { channelPage } from "../../channel.ts";
import { type ChannelInfo, languageName } from "../../channel-info.ts";
import { formatDuration, type Recording } from "../../past.ts";
import { FollowButton } from "../FollowButton.tsx";
import { ShareControl } from "../ShareControl.tsx";
import { viewers } from "./ChannelRail.tsx";
import { ReportMenu } from "./ReportMenu.tsx";
import { initial } from "./useLiveChannels.ts";

interface Props {
  name: string;
  stream: string;
  /** Undefined while unknown, or when the channel is not in the directory. */
  viewerCount: number | undefined;
  live: boolean;
  /** The player's status line (#status). */
  status: string;
  /** Front row and clip buttons. */
  actions: ReactNode;
  /** What the streamer says about the stream; undefined while unknown. */
  info?: ChannelInfo;
  /** The link Share copies, read at the click. */
  shareUrl: () => string;
}

export function ChannelBar({
  name,
  stream,
  viewerCount,
  live,
  status,
  actions,
  info,
  shareUrl,
}: Props) {
  const startedAt = useStartedAt(stream, live);
  const uptime = useUptime(startedAt);
  return (
    <section className="channel-bar" aria-label="Channel">
      <div className="channel-badge" aria-hidden="true">
        <Avatar name={name} url={info?.avatar_url} />
        {live && <span className="live-tag">LIVE</span>}
      </div>
      <div className="channel-who">
        <h1>
          <a href={channelPage(stream)}>{name}</a>
        </h1>
        {info?.title ? (
          <p className="channel-title">{info.title}</p>
        ) : (
          <p className="quiet channel-what">{live ? "Live on Zaal" : "Offline"}</p>
        )}
        {info && <StreamTags info={info} />}
      </div>
      <div className="channel-side">
        <div className="channel-actions">
          <FollowButton
            channel={{
              name,
              broadcast: stream,
              viewers: viewerCount,
              title: info?.title,
              category: info?.category,
              tags: info?.tags,
              language: info?.language,
              mature: info?.mature,
            }}
            live={live}
          />
          {actions}
          <ShareControl url={shareUrl} label="Share" title={`${name} on Zaal`} />
          <ReportMenu target={{ type: "channel", id: name }} subject={name} />
        </div>
        <p className="channel-numbers">
          {viewerCount !== undefined && (
            <span className="viewers" title="Watching now">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-8 8c0-4 4-6 8-6s8 2 8 6z" />
              </svg>
              {viewers(viewerCount)}
            </span>
          )}
          {uptime && (
            <span className="uptime" title="Live for">
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <circle cx="12" cy="12" r="8" className="stroke" />
                <path d="M12 8v4l3 2" className="stroke" />
              </svg>
              <span className="sr">Live for </span>
              <span className="mono">{uptime}</span>
            </span>
          )}
        </p>
        <output id="status" className="status mono">
          {status}
        </output>
      </div>
    </section>
  );
}

/** The streamer's image, or the first letter of the name when there is none or it fails. */
function Avatar({ name, url }: { name: string; url: string | undefined }) {
  const [failed, setFailed] = useState<string>();
  if (!url || failed === url) return <span className="badge">{initial(name)}</span>;
  return (
    <img
      className="badge avatar"
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(url)}
    />
  );
}

/** The stream's category, mature flag, language and tags, when the streamer set any. */
function StreamTags({ info }: { info: ChannelInfo }) {
  if (!info.category && !info.mature && !info.language && info.tags.length === 0) return null;
  return (
    <ul className="stream-tags" aria-label="About the stream">
      {info.category && (
        <li className="stream-category" title="Category">
          <a href={categoryPage(info.category)}>{info.category}</a>
        </li>
      )}
      {info.mature && (
        <li className="stream-mature" title="The streamer marked this stream for adults">
          Mature
        </li>
      )}
      {info.language && (
        <li className="tag" title="Language">
          {languageName(info.language)}
        </li>
      )}
      {info.tags.map((tag) => (
        <li key={tag} className="tag">
          {tag}
        </li>
      ))}
    </ul>
  );
}

/** When the broadcast in progress began, from its recording so far (#165). */
function useStartedAt(stream: string, live: boolean): number | undefined {
  const [startedAt, setStartedAt] = useState<number | undefined>();
  useEffect(() => {
    if (!live) {
      setStartedAt(undefined);
      return;
    }
    let current = true;
    const query = new URLSearchParams({ broadcast: stream, live: "1" });
    fetch(`/api/vods?${query}`)
      .then((response) => (response.ok ? response.json() : { recordings: [] }))
      .then(({ recordings }: { recordings: (Recording & { live?: boolean })[] }) => {
        const started = recordings.find((recording) => recording.live)?.started_at;
        if (current && started) setStartedAt(Date.parse(started));
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [stream, live]);
  return startedAt;
}

function useUptime(startedAt: number | undefined): string | undefined {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  if (startedAt === undefined) return undefined;
  return formatDuration(Math.max(0, now - startedAt));
}

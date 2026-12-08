// The channel's row under the video: its badge with LIVE, its name, live viewers, how long it has
// been live and the player's status, then the front row, clipping and sharing.
import { type ReactNode, useEffect, useState } from "react";
import { channelPage } from "../../channel.ts";
import { formatDuration, type Recording } from "../../past.ts";
import { viewers } from "./ChannelRail.tsx";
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
}

export function ChannelBar({ name, stream, viewerCount, live, status, actions }: Props) {
  const startedAt = useStartedAt(stream, live);
  const uptime = useUptime(startedAt);
  return (
    <section className="channel-bar" aria-label="Channel">
      <div className="channel-badge" aria-hidden="true">
        <span className="badge">{initial(name)}</span>
        {live && <span className="live-tag">LIVE</span>}
      </div>
      <div className="channel-who">
        <h1>
          <a href={channelPage(stream)}>{name}</a>
        </h1>
        <p className="quiet channel-what">{live ? "Live on Zaal" : "Offline"}</p>
      </div>
      <div className="channel-side">
        <div className="channel-actions">
          {actions}
          <ShareButton />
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

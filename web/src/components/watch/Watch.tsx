// The watch page, laid out like Twitch around a player that works like YouTube's: live channels
// on the left, the video with the channel's row and past broadcasts under it, and chat held to
// the picture in a column on the right whose width the viewer sets.
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Player, PlayerOptions } from "../../../player/index.ts";
import { type Clip, createClip, MAX_LIVE_CLIP_MS, signedIn } from "../../clips.ts";
import { type ChatConfig, chatConfig, watchConfig } from "../../config.ts";
import { frontRowSeats } from "../../frontrow.ts";
import { startHeartbeat } from "../../heartbeat.ts";
import { formatDuration, pastBroadcasts, type Recording, vodPage } from "../../past.ts";
import { relaySession } from "../../session.ts";
import "../../styles/watch.css";
import { ChatPanel } from "../ChatPanel.tsx";
import { PlayerFrame } from "../player/PlayerFrame.tsx";
import { usePlayer } from "../player/usePlayer.ts";
import {
  type PlayerStatus,
  type StatusActions,
  statusText,
  usePlayerStatus,
} from "../player/usePlayerStatus.ts";
import { Shell } from "../Shell.tsx";
import { ChannelBar } from "./ChannelBar.tsx";
import { ChannelRail } from "./ChannelRail.tsx";
import { ChatColumn } from "./ChatColumn.tsx";
import { useStored } from "./stored.ts";
import { useLiveChannels } from "./useLiveChannels.ts";

export function Watch() {
  const config = useMemo(() => watchConfig(import.meta.env, location.search), []);
  const chat = useMemo<ChatConfig>(() => chatConfig(import.meta.env, location.search), []);
  const options = useMemo<PlayerOptions>(
    () => ({
      broadcast: config.broadcast,
      ...("sessionUrl" in config
        ? { session: relaySession(config.sessionUrl, config.broadcast) }
        : { relayUrl: config.relayUrl }),
      muted: true,
      volume: 1,
      // The front row needs the control plane, which a page with relay tokens has.
      ...("sessionUrl" in config && {
        frontRow: frontRowSeats("/api/stage/front-row", config.broadcast),
      }),
    }),
    [config],
  );
  const container = useRef<HTMLDivElement>(null);
  const player = usePlayer(container, options, { url: "/api/qoe", broadcast: config.broadcast });
  const playerRef = useRef<Player | null>(null);
  playerRef.current = player;
  const [status, actions] = usePlayerStatus(player);
  const [, redraw] = useState(0);
  const changed = useCallback(() => redraw((n) => n + 1), []);
  // A ladder such as live.hang/transcode.hang is recorded under its stream, live.hang.
  const stream = config.broadcast.split("/")[0] ?? config.broadcast;

  useEffect(
    () =>
      startHeartbeat({
        broadcast: config.broadcast,
        // The player starts playing, so it counts before it is made.
        watching: () => !(playerRef.current?.paused ?? false),
      }),
    [config.broadcast],
  );

  const channels = useLiveChannels();
  const listed = channels?.find(
    (channel) => channel.broadcast === config.broadcast || channel.broadcast === stream,
  );
  const name = listed?.name ?? stream.replace(/\.hang$/, "");
  // Live while listed or while the player shows it; a broadcast need not be a listed channel.
  const live = listed !== undefined || status.tier !== undefined;

  const [railOpen, setRailOpen] = useStored("zaal-rail-open", false);
  const [chatOpen, setChatOpen] = useStored("zaal-chat-open", true);
  const [chatWidth, setChatWidth] = useStored("zaal-chat-width", 340);
  const [theater, setTheater] = useState(false);
  const toggleTheater = useCallback(() => setTheater((on) => !on), []);
  useEffect(() => {
    // The header lives in the shell, outside this component.
    document.documentElement.toggleAttribute("data-theater", theater);
    return () => document.documentElement.removeAttribute("data-theater");
  }, [theater]);

  return (
    <Shell app>
      <div
        className="watch"
        data-theater={theater || undefined}
        style={{ "--chat-width-saved": `${chatWidth}px` } as CSSProperties}
      >
        <ChannelRail
          channels={channels}
          open={railOpen}
          toggle={() => setRailOpen(!railOpen)}
          current={config.broadcast}
        />
        <div className="watch-main">
          <PlayerFrame
            player={player}
            status={status}
            container={container}
            changed={changed}
            theater={theater}
            onTheater={toggleTheater}
          />
          <ChannelBar
            name={name}
            stream={stream}
            viewerCount={listed?.viewers}
            live={live}
            status={statusText(status)}
            actions={
              <>
                <FrontRowButton player={player} status={status} actions={actions} />
                <ClipButton player={player} stream={stream} />
              </>
            }
          />
          <PastBroadcasts stream={stream} />
        </div>
        {!chatOpen && (
          <button
            type="button"
            className="icon-button chat-expand"
            aria-label="Expand chat"
            title="Expand chat"
            onClick={() => setChatOpen(true)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M20 5v14M16 12H4m5-5-5 5 5 5" />
            </svg>
          </button>
        )}
        <div className="watch-chat-slot" hidden={!chatOpen}>
          <ChatColumn
            width={chatWidth}
            setWidth={setChatWidth}
            collapse={() => setChatOpen(false)}
            popOut={`/chat.html?${new URLSearchParams({ broadcast: stream })}`}
          >
            <ChatPanel
              config={chat}
              idPrefix="chat-"
              frameTime={() => playerRef.current?.wallClock?.getTime()}
            />
          </ChatColumn>
        </div>
      </div>
    </Shell>
  );
}

/** Offered while the stream's Stage room has a seat free, and while sitting in it. */
function FrontRowButton({
  player,
  status,
  actions: { setProblem, withdrawFrontRow },
}: {
  player: Player | null;
  status: PlayerStatus;
  actions: StatusActions;
}) {
  const [joining, setJoining] = useState(false);
  const onStage = status.tier === "stage";
  if (!onStage && !status.frontRow) return null;
  const frontRow = () => {
    if (!player) return;
    if (onStage) {
      player.leaveFrontRow();
      return;
    }
    setJoining(true);
    player
      .joinFrontRow()
      .catch((error: Error) => {
        withdrawFrontRow();
        setProblem(error.message);
      })
      .finally(() => setJoining(false));
  };
  return (
    <button id="front-row" className="btn" type="button" disabled={joining} onClick={frontRow}>
      {onStage ? "Leave the front row" : "Watch from the front row"}
    </button>
  );
}

type ClipResult =
  | { state: "idle" }
  | { state: "clipping" }
  | { state: "done"; clip: Clip }
  | {
      state: "failed";
      reason: string;
    };

/** Signed-in viewers may clip the last 30 s, up to the frame on their screen. */
function ClipButton({ player, stream }: { player: Player | null; stream: string }) {
  const [allowed, setAllowed] = useState(false);
  const [result, setResult] = useState<ClipResult>({ state: "idle" });
  useEffect(() => {
    let current = true;
    void signedIn().then((yes) => {
      if (current) setAllowed(yes);
    });
    return () => {
      current = false;
    };
  }, []);

  const clip = () => {
    setResult({ state: "clipping" });
    createClip({
      broadcast: stream,
      duration_ms: MAX_LIVE_CLIP_MS,
      at_ms: player?.wallClock?.getTime(),
    }).then(
      (made) => setResult({ state: "done", clip: made }),
      (error: Error) => setResult({ state: "failed", reason: error.message }),
    );
  };

  return (
    <>
      {allowed && (
        <button
          id="clip"
          className="btn"
          type="button"
          disabled={result.state === "clipping"}
          onClick={clip}
        >
          Clip the last 30 s
        </button>
      )}
      <output id="clip-result" className="clip-result">
        {result.state === "clipping" && "clipping…"}
        {result.state === "failed" && `cannot clip: ${result.reason}`}
        {result.state === "done" && (
          <>
            Clip:{" "}
            <a id="clip-link" href={result.clip.page}>
              {new URL(result.clip.page, location.href).href}
            </a>
          </>
        )}
      </output>
    </>
  );
}

/** The stream's finished recordings, if the server keeps any. */
function PastBroadcasts({ stream }: { stream: string }) {
  const [recordings, setRecordings] = useState<Recording[] | undefined>();
  useEffect(() => {
    let current = true;
    void pastBroadcasts(stream)
      .catch(() => undefined)
      .then((found) => {
        if (current) setRecordings(found);
      });
    return () => {
      current = false;
    };
  }, [stream]);
  if (!recordings) return null;
  return (
    <section id="past" className="past" aria-labelledby="past-title">
      <h2 id="past-title">Past broadcasts</h2>
      <ul id="past-list">
        {recordings.length === 0 && <li>None yet</li>}
        {recordings.map((recording) => (
          <li key={recording.id}>
            <a href={vodPage(stream, recording.id)}>
              {recording.started_at
                ? new Date(recording.started_at).toLocaleString()
                : recording.id}
            </a>{" "}
            · <span className="duration">{formatDuration(recording.duration_ms)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

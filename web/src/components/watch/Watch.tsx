// The watch page: the player, its controls and status, the front row, clipping, past broadcasts
// and chat held to the picture.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Player, PlayerOptions } from "../../../player/index.ts";
import { type Clip, createClip, MAX_LIVE_CLIP_MS, signedIn } from "../../clips.ts";
import { type ChatConfig, chatConfig, watchConfig } from "../../config.ts";
import { frontRowSeats } from "../../frontrow.ts";
import { startHeartbeat } from "../../heartbeat.ts";
import { formatDuration, pastBroadcasts, type Recording, vodPage } from "../../past.ts";
import { relaySession } from "../../session.ts";
import "../../styles/watch.css";
import { ChatPanel } from "../ChatPanel.tsx";
import { usePlayer } from "../player/usePlayer.ts";
import { statusText, usePlayerStatus } from "../player/usePlayerStatus.ts";
import { Shell } from "../Shell.tsx";

const startVolume = 1;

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
      volume: startVolume,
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

  return (
    <Shell>
      <div className="watch">
        <div className="watch-main">
          <div id="player" ref={container} className="player" />
          <Controls player={player} stream={stream} />
          <PastBroadcasts stream={stream} />
        </div>
        <aside className="watch-chat" aria-label="Chat">
          <h2>Chat</h2>
          <ChatPanel
            config={chat}
            idPrefix="chat-"
            frameTime={() => playerRef.current?.wallClock?.getTime()}
          />
        </aside>
      </div>
    </Shell>
  );
}

function Controls({ player, stream }: { player: Player | null; stream: string }) {
  const [status, { setProblem, withdrawFrontRow }] = usePlayerStatus(player);
  const [, redraw] = useState(0);
  const [joining, setJoining] = useState(false);
  const onStage = status.tier === "stage";

  const togglePlay = () => {
    if (!player) return;
    if (player.paused) player.play();
    else player.pause();
    redraw((n) => n + 1);
  };
  const toggleMute = () => {
    if (!player) return;
    player.muted = !player.muted;
    redraw((n) => n + 1);
  };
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
    <div className="controls">
      <button className="btn" type="button" onClick={togglePlay}>
        {status.paused ? "Play" : "Pause"}
      </button>
      <button className="btn" type="button" onClick={toggleMute}>
        {status.muted ? "Unmute" : "Mute"}
      </button>
      <label className="volume">
        Volume{" "}
        <input
          id="volume"
          type="range"
          min="0"
          max="1"
          step="0.05"
          defaultValue={startVolume}
          onInput={(event) => {
            if (player) player.volume = Number(event.currentTarget.value);
          }}
        />
      </label>
      {(onStage || status.frontRow) && (
        <button id="front-row" className="btn" type="button" disabled={joining} onClick={frontRow}>
          {onStage ? "Leave the front row" : "Watch from the front row"}
        </button>
      )}
      <ClipButton player={player} stream={stream} />
      <output id="status" className="status mono">
        {statusText(status)}
      </output>
    </div>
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

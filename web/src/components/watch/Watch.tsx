// The watch page, laid out like Twitch around a player that works like YouTube's: live channels
// on the left, the video with the channel's row and past broadcasts under it, and chat held to
// the picture in a column on the right whose width the viewer sets.

import { Centrifuge } from "centrifuge";
import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { loadReplay, type ReplayMessage, reached, replayLine } from "../../../chat/replay.ts";
import type { Player, PlayerOptions } from "../../../player/index.ts";
import { type Clip, createClip, MAX_LIVE_CLIP_MS, signedIn } from "../../clips.ts";
import { type ChatConfig, chatConfig, watchConfig } from "../../config.ts";
import { frontRowSeats } from "../../frontrow.ts";
import { startHeartbeat } from "../../heartbeat.ts";
import { allowsMature, confirmMature, matureConfirmed } from "../../mature.ts";
import {
  formatDuration,
  liveBroadcastRecording,
  pastBroadcasts,
  type Recording,
  vodPage,
} from "../../past.ts";
import { relaySession } from "../../session.ts";
import "../../styles/watch.css";
import { ChatPanel } from "../ChatPanel.tsx";
import { ChatRow } from "../ChatRow.tsx";
import { PlayerFrame } from "../player/PlayerFrame.tsx";
import { usePlayer } from "../player/usePlayer.ts";
import {
  type PlayerStatus,
  type StatusActions,
  statusText,
  usePlayerStatus,
} from "../player/usePlayerStatus.ts";
import { Shell } from "../Shell.tsx";
import { About } from "./About.tsx";
import { ChannelBar } from "./ChannelBar.tsx";
import { ChannelRail } from "./ChannelRail.tsx";
import { ChatColumn } from "./ChatColumn.tsx";
import { ReportMenu } from "./ReportMenu.tsx";
import { useStored } from "./stored.ts";
import { useChannelInfoState } from "./useChannelInfo.ts";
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
  // The recording in the URL the page opened with. The page rewrites the URL as the viewer moves
  // between live and recordings, so it is read once.
  const [requestedRecording] = useState(() =>
    new URLSearchParams(location.search).get("recording"),
  );
  const [recording, setRecording] = useState<Recording | null>(null);
  const [liveRecording, setLiveRecording] = useState<Recording | null>(null);
  // `t` (seconds) starts a recording in the URL there; the clip page links with it.
  const [rewindPosition, setRewindPosition] = useState<number | undefined>(() => {
    const t = Number(new URLSearchParams(location.search).get("t"));
    return requestedRecording && Number.isFinite(t) && t > 0 ? t : undefined;
  });
  const [recordingLoading, setRecordingLoading] = useState(requestedRecording !== null);
  const mediaRef = useRef<HTMLVideoElement | null>(null);
  const setMedia = useCallback((video: HTMLVideoElement | null) => {
    mediaRef.current = video;
  }, []);
  const [stats, setStats] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  // A ladder such as live.hang/transcode.hang is recorded under its stream, live.hang.
  const stream = config.broadcast.split("/")[0] ?? config.broadcast;
  const { info, settled: infoSettled } = useChannelInfoState(stream);
  // A mature stream does not play, live or as a recording, until the viewer confirms; the page
  // waits for the info so a mature stream never starts. The confirmation lasts for the session.
  const [confirmed, setConfirmed] = useState(() => matureConfirmed(stream));
  useEffect(() => setConfirmed(matureConfirmed(stream)), [stream]);
  const gated = !infoSettled || (info?.mature === true && !confirmed && !allowsMature());
  const player = usePlayer(
    container,
    options,
    { url: "/api/qoe", broadcast: config.broadcast },
    !gated && (recordingLoading ? false : recording === null),
  );
  const playerRef = useRef<Player | null>(null);
  playerRef.current = player;
  const [status, actions] = usePlayerStatus(player);
  const [, redraw] = useState(0);
  const changed = useCallback(() => redraw((n) => n + 1), []);

  useEffect(() => {
    let current = true;
    const load = async () => {
      const recordings = await pastBroadcasts(stream, { live: true }).catch(() => undefined);
      if (!current) return;
      if (requestedRecording) {
        const found = recordings?.find((item) => item.id === requestedRecording);
        setRecording(found ?? null);
        setRecordingLoading(false);
      }
    };
    if (requestedRecording) {
      void load();
    }
    return () => {
      current = false;
    };
  }, [stream, requestedRecording]);

  useEffect(
    () =>
      startHeartbeat({
        broadcast: config.broadcast,
        // The player starts playing, so it counts before it is made.
        watching: () => !gated && !(playerRef.current?.paused ?? false),
      }),
    [config.broadcast, gated],
  );

  const channels = useLiveChannels();
  const listed = channels?.find(
    (channel) => channel.broadcast === config.broadcast || channel.broadcast === stream,
  );
  const name = listed?.name ?? stream.replace(/\.hang$/, "");
  // Live while listed or while the player shows it; a broadcast need not be a listed channel.
  const live = listed !== undefined;
  // Before the directory first answers, the channel is neither live nor offline.
  const offline = channels !== undefined && listed === undefined;
  useEffect(() => {
    if (!live || requestedRecording) return;
    let current = true;
    const poll = () => {
      void liveBroadcastRecording(stream)
        .then((found) => {
          if (current) setLiveRecording(found ?? null);
        })
        .catch(() => undefined);
    };
    poll();
    const timer = setInterval(poll, 5_000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [live, requestedRecording, stream]);
  const [seenLive, setSeenLive] = useState(false);
  useEffect(() => {
    if (live) setSeenLive(true);
  }, [live]);
  useEffect(() => {
    // A channel that was live and went offline carries on in its recording, as on YouTube.
    if (!seenLive || !offline || requestedRecording) return;
    const poll = () => {
      void pastBroadcasts(stream).then((found) => {
        if (found?.[0]) setRecording(found[0]);
      });
    };
    poll();
    const timer = setInterval(poll, 5_000);
    return () => clearInterval(timer);
  }, [seenLive, offline, requestedRecording, stream]);
  useEffect(() => {
    if (recording?.live && liveRecording) setRecording(liveRecording);
  }, [liveRecording, recording?.live]);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    params.set("broadcast", config.broadcast);
    if (recording && !recording.live) params.set("recording", recording.id);
    else params.delete("recording");
    const url = `/?${params}`;
    if (url !== `${location.pathname}${location.search}`) history.replaceState(null, "", url);
  }, [recording, config.broadcast]);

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
          {gated ? (
            <MatureGate
              waiting={!infoSettled}
              onConfirm={() => {
                confirmMature(stream);
                setConfirmed(true);
              }}
            />
          ) : (
            <PlayerFrame
              player={player}
              status={status}
              container={container}
              changed={changed}
              theater={theater}
              onTheater={toggleTheater}
              recording={recording ?? undefined}
              liveRecording={liveRecording ?? undefined}
              rewindPosition={rewindPosition}
              onRewind={(position) => {
                if (liveRecording) {
                  setRewindPosition(position);
                  setRecording(liveRecording);
                }
              }}
              onLive={() => setRecording(null)}
              onMedia={setMedia}
              onStats={setStats}
            />
          )}
          <ChannelBar
            name={name}
            stream={stream}
            viewerCount={listed?.viewers}
            live={live}
            info={info}
            shareUrl={() =>
              // A past broadcast is shared from where it is playing; the live page as it is.
              recording && !recording.live
                ? new URL(
                    vodPage(config.broadcast, recording.id, mediaRef.current?.currentTime ?? 0),
                    location.origin,
                  ).href
                : location.href
            }
            status={
              stats
                ? `Tier ${status.tier ?? "—"} · ${status.rung?.height ? `${status.rung.height}p` : "rung —"} · ${
                    status.latency
                      ? `${(status.latency.ms / 1000).toFixed(2)} s behind live`
                      : "latency —"
                  } · dropped frames 0`
                : recording
                  ? recording.live
                    ? "rewound · LIVE returns to the live edge"
                    : "past broadcast"
                  : statusText(status)
            }
            actions={
              <>
                <FrontRowButton player={player} status={status} actions={actions} />
                <ClipButton
                  player={player}
                  stream={stream}
                  recording={recording ?? undefined}
                  videoRef={mediaRef}
                />
              </>
            }
          />
          <About name={name} info={info} />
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
            {recording ? (
              <ReplayChat config={chat} recording={recording} video={() => mediaRef.current} />
            ) : (
              <ChatPanel
                config={chat}
                idPrefix="chat-"
                frameTime={() => playerRef.current?.wallClock?.getTime()}
              />
            )}
          </ChatColumn>
        </div>
      </div>
    </Shell>
  );
}

/** Stands in for the picture of a mature stream until the viewer says they want to watch it. */
function MatureGate({ waiting, onConfirm }: { waiting: boolean; onConfirm: () => void }) {
  return (
    <section className="mature-gate" aria-label="Mature stream">
      {!waiting && (
        <>
          <h2>This stream is for adults</h2>
          <p>
            The streamer marked it mature. It may contain content that is not suitable for everyone.
          </p>
          <button id="mature-confirm" className="btn" type="button" onClick={onConfirm}>
            Start watching
          </button>
        </>
      )}
    </section>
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
function ClipButton({
  player,
  stream,
  recording,
  videoRef,
}: {
  player: Player | null;
  stream: string;
  recording?: Recording;
  videoRef: RefObject<HTMLVideoElement | null>;
}) {
  const [allowed, setAllowed] = useState(false);
  const [result, setResult] = useState<ClipResult>({ state: "idle" });
  const [clipLength, setClipLength] = useState(30);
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
    const made = recording
      ? createClip({
          broadcast: stream,
          recording: recording.id,
          start_ms: Math.round((videoRef.current?.currentTime ?? 0) * 1000),
          duration_ms: clipLength * 1000,
        })
      : createClip({
          broadcast: stream,
          duration_ms: MAX_LIVE_CLIP_MS,
          at_ms: player?.wallClock?.getTime(),
        });
    made.then(
      (made) => setResult({ state: "done", clip: made }),
      (error: Error) => setResult({ state: "failed", reason: error.message }),
    );
  };

  return (
    <>
      {allowed && (
        <>
          {recording && (
            <label>
              Clip length (s)
              <input
                id="clip-length"
                type="number"
                min="1"
                max="60"
                value={clipLength}
                onChange={(event) => setClipLength(Number(event.currentTarget.value))}
              />
            </label>
          )}
          <button
            id="clip"
            className="btn"
            type="button"
            disabled={result.state === "clipping"}
            onClick={clip}
          >
            {recording ? "Clip from here" : "Clip the last 30 s"}
          </button>
        </>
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

function ReplayChat({
  config,
  recording,
  video,
}: {
  config: ChatConfig;
  recording: Recording;
  video: () => HTMLVideoElement | null;
}) {
  const [status, setStatus] = useState("loading replay");
  const [messages, setMessages] = useState<ReplayMessage[]>([]);
  const lines = useMemo(() => messages.map(replayLine), [messages]);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    let current = true;
    if (!recording.started_at) {
      setStatus("no chat replay: the broadcast has no capture clock");
      return;
    }
    const started = Date.parse(recording.started_at);
    const client = new Centrifuge(config.gatewayUrl);
    client.connect();
    void loadReplay(
      (method, data) => client.rpc(method, data),
      config.channel,
      started,
      started + recording.duration_ms,
    ).then(
      (found) => {
        if (!current) return;
        setMessages(found);
        setStatus(`${found.length} messages in ${config.channel}`);
      },
      (error: Error) => {
        if (current) setStatus(`chat replay failed: ${error.message}`);
      },
    );
    return () => {
      current = false;
      client.disconnect();
    };
  }, [config, recording]);

  useEffect(() => {
    if (!recording.started_at) return;
    const started = Date.parse(recording.started_at);
    const timer = setInterval(() => {
      const element = video();
      const due = reached(messages, started + (element?.currentTime ?? 0) * 1000);
      setShown((current) => (due === current ? current : due));
    }, 100);
    return () => clearInterval(timer);
  }, [messages, recording.started_at, video]);

  return (
    <section className="chat-panel" aria-label="Chat replay">
      <p id="chat-status" role="status" className="chat-status">
        {status}
      </p>
      <ul id="chat-log" className="chat-log" aria-live="polite">
        {lines.slice(0, shown).map((line) => (
          <ChatRow key={line.id} line={line} />
        ))}
      </ul>
    </section>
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
            · <span className="duration">{formatDuration(recording.duration_ms)}</span>{" "}
            <ReportMenu
              target={{ type: "broadcast", id: `${stream}/${recording.id}` }}
              subject={`the broadcast of ${recording.started_at ? new Date(recording.started_at).toLocaleString() : recording.id}`}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

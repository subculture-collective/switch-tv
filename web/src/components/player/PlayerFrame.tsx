// The picture with its control bar over it, as on a video site: the bar fades out while the
// stream plays and the pointer rests, clicking the picture pauses or plays, and the keyboard
// drives it (k or Space, m, f, i, and the up and down arrows).
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Player } from "../../../player/index.ts";
import { formatDuration, type Recording } from "../../past.ts";
import { getCaptions, getQuality, rungFor } from "../../preferences.ts";
import type { PlayerStatus } from "./usePlayerStatus.ts";

/** How long the pointer rests before the bar fades out. */
const IDLE_MS = 3_000;
const VOLUME_STEP = 0.05;

interface Props {
  player: Player | null;
  status: PlayerStatus;
  /** Where the player draws its picture. */
  container: RefObject<HTMLDivElement | null>;
  /** Called after a control changes the player, so the page shows the new state. */
  changed: () => void;
  /** Theater mode: the button and the t key call `onTheater`, if given. */
  theater?: boolean;
  onTheater?: () => void;
  recording?: Recording;
  liveRecording?: Recording;
  rewindPosition?: number;
  onRewind?: (position: number) => void;
  onLive?: () => void;
  onMedia?: (video: HTMLVideoElement | null) => void;
  onStats?: (open: boolean) => void;
}

export function PlayerFrame({
  player,
  status,
  container,
  changed,
  theater,
  onTheater,
  recording,
  liveRecording,
  rewindPosition,
  onRewind,
  onLive,
  onMedia,
  onStats,
}: Props) {
  const frame = useRef<HTMLDivElement>(null);
  const [idle, setIdle] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [pip, setPip] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [mediaPaused, setMediaPaused] = useState(true);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [mediaPosition, setMediaPosition] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [settings, setSettings] = useState(false);
  const [stats, setStats] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [pinnedRung, setPinnedRung] = useState<string | undefined>();
  const lastTouch = useRef<{ at: number; x: number } | undefined>(undefined);
  const touchShown = useRef(false);
  const recordingPlaylist = recording?.playlist;
  const recordingDuration = recording?.duration_ms;

  // The viewer's starting quality (#264) is applied once per player, when its rungs are known;
  // a choice made in the settings menu afterwards stands.
  const qualityFor = useRef<Player | null>(null);
  useEffect(() => {
    if (!player || qualityFor.current === player || status.rungs.length === 0) return;
    qualityFor.current = player;
    const rung = rungFor(status.rungs, getQuality());
    if (!rung) return;
    setPinnedRung(rung.id);
    player.setRung(rung);
  }, [player, status.rungs]);

  // Captions the viewer asked for (#264) are shown on any video that has a caption track.
  useEffect(() => {
    const element = container.current;
    if (!element || !getCaptions()) return;
    const show = () => {
      for (const video of element.querySelectorAll("video")) {
        for (const track of video.textTracks) {
          if (track.kind === "captions" || track.kind === "subtitles") track.mode = "showing";
        }
      }
    };
    show();
    const watch = new MutationObserver(show);
    watch.observe(element, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [container]);

  useEffect(() => {
    if (!recordingPlaylist) return;
    const element = container.current;
    if (!element) return;
    let hls: import("hls.js").default | undefined;
    let closed = false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    element.replaceChildren(video);
    onMedia?.(video);

    const refresh = () => {
      setMediaPaused(video.paused);
      setMediaDuration(
        Number.isFinite(video.duration) ? video.duration : (recordingDuration ?? 0) / 1000,
      );
      setMediaPosition(video.currentTime);
      let end = video.duration || (recordingDuration ?? 0) / 1000;
      for (let i = 0; i < video.buffered.length; i++) {
        if (
          video.buffered.start(i) <= video.currentTime &&
          video.currentTime <= video.buffered.end(i)
        ) {
          end = video.buffered.end(i);
          break;
        }
      }
      setBufferedEnd(end);
      changed();
    };
    video.addEventListener("play", refresh);
    video.addEventListener("pause", refresh);
    video.addEventListener("timeupdate", refresh);
    video.addEventListener("durationchange", refresh);
    video.addEventListener("progress", refresh);
    refresh();

    void import("hls.js").then(({ default: Hls }) => {
      if (closed) return;
      if (Hls.isSupported()) {
        hls = new Hls();
        hls.loadSource(recordingPlaylist);
        hls.attachMedia(video);
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = recordingPlaylist;
      }
      if (rewindPosition !== undefined) {
        video.addEventListener(
          "loadedmetadata",
          () => {
            video.currentTime = rewindPosition;
          },
          { once: true },
        );
      }
      void video.play().catch(() => undefined);
    });
    return () => {
      closed = true;
      video.removeEventListener("play", refresh);
      video.removeEventListener("pause", refresh);
      video.removeEventListener("timeupdate", refresh);
      video.removeEventListener("durationchange", refresh);
      video.removeEventListener("progress", refresh);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
      video.remove();
      onMedia?.(null);
    };
  }, [recordingPlaylist, recordingDuration, rewindPosition, container, changed, onMedia]);

  const wake = useCallback(() => {
    setIdle(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setIdle(true), IDLE_MS);
  }, []);
  useEffect(() => {
    wake();
    return () => clearTimeout(timer.current);
  }, [wake]);

  const togglePlay = useCallback(() => {
    if (recording || liveRecording) {
      const video = container.current?.querySelector("video");
      if (!video) return;
      if (video.paused) void video.play();
      else video.pause();
      changed();
      return;
    }
    if (!player) return;
    if (player.paused) player.play();
    else player.pause();
    changed();
  }, [player, changed, recording, liveRecording, container]);
  const toggleMute = useCallback(() => {
    if (!player) return;
    player.muted = !player.muted;
    changed();
  }, [player, changed]);
  const setVolume = useCallback(
    (volume: number) => {
      if (!player) return;
      player.volume = Math.min(1, Math.max(0, Math.round(volume * 100) / 100));
      // Turning the sound up is a request to hear it.
      if (player.volume > 0 && player.muted) player.muted = false;
      changed();
    },
    [player, changed],
  );
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void frame.current?.requestFullscreen().catch(() => undefined);
  }, []);
  const togglePip = useCallback(() => {
    if (!container.current) return;
    void pictureInPicture(container.current, setPip).catch(() => setPip(false));
  }, [container]);

  useEffect(() => {
    const change = () => setFullscreen(document.fullscreenElement === frame.current);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      // A control has handled the key, such as an arrow in the chat's picker.
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey || typing(event.target)) return;
      const action: Record<string, () => void> = {
        k: togglePlay,
        " ": togglePlay,
        m: toggleMute,
        f: toggleFullscreen,
        i: togglePip,
        ...(onTheater && { t: onTheater }),
        ArrowUp: () => setVolume((player?.volume ?? 1) + VOLUME_STEP),
        ArrowDown: () => setVolume((player?.volume ?? 1) - VOLUME_STEP),
      };
      if (recording || liveRecording) {
        const seek = (seconds: number) => {
          if (!recording && liveRecording) {
            const edge = liveRecording.duration_ms / 1000;
            const target = Math.min(edge, Math.max(0, (rewindPosition ?? edge) + seconds));
            if (target >= edge - 1) onLive?.();
            else onRewind?.(target);
            return;
          }
          seekMedia(container, seconds);
        };
        action.j = () => seek(-10);
        action.l = () => seek(10);
        action.ArrowLeft = () => seek(-10);
        action.ArrowRight = () => seek(10);
      }
      const run = action[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      // Space would also press a focused button, and the arrows would scroll the page.
      if (!run || (event.key === " " && event.target instanceof HTMLButtonElement)) return;
      event.preventDefault();
      run();
      wake();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [
    togglePlay,
    toggleMute,
    toggleFullscreen,
    togglePip,
    setVolume,
    player,
    wake,
    onTheater,
    recording,
    liveRecording,
    rewindPosition,
    onRewind,
    onLive,
    container,
  ]);

  const paused = recording ? mediaPaused : status.paused;
  const hidden = idle && !paused;
  const volume = status.muted ? 0 : status.volume;
  const live = !status.paused && status.tier !== undefined;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only shows the bar; the bar's controls do the work
    <div
      ref={frame}
      className="player-frame"
      data-idle={hidden || undefined}
      onPointerMove={wake}
      onPointerLeave={(event) => {
        // A finger lifting off the screen also leaves; a tap shows the bar, so it stays.
        if (event.pointerType !== "touch") setIdle(true);
      }}
      onFocus={wake}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the bar's Play button and the k key do the same for keyboards */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: as above */}
      <div
        id="player"
        ref={container}
        className="player"
        onClick={(event) => {
          if (!matchMedia("(pointer: coarse)").matches) togglePlay();
          else event.preventDefault();
        }}
        onDoubleClick={toggleFullscreen}
        onPointerUp={(event) => {
          if (event.pointerType !== "touch") return;
          const now = performance.now();
          const previous = lastTouch.current;
          const rect = frame.current?.getBoundingClientRect();
          if (previous && now - previous.at < 300 && Math.abs(previous.x - event.clientX) < 120) {
            lastTouch.current = undefined;
            if (event.clientX < (rect?.left ?? 0) + (rect?.width ?? 0) / 2) {
              if (!recording && liveRecording) {
                const edge = liveRecording.duration_ms / 1000;
                onRewind?.(Math.max(0, (rewindPosition ?? edge) - 10));
              } else {
                seekMedia(container, -10);
              }
            } else if (!recording && liveRecording) {
              onRewind?.(
                Math.min(
                  liveRecording.duration_ms / 1000,
                  (rewindPosition ?? liveRecording.duration_ms / 1000) + 10,
                ),
              );
            } else {
              seekMedia(container, 10);
            }
            touchShown.current = true;
            wake();
            return;
          }
          lastTouch.current = { at: now, x: event.clientX };
          if (touchShown.current) {
            touchShown.current = false;
            setIdle(true);
          } else {
            touchShown.current = true;
            setIdle(false);
          }
          clearTimeout(timer.current);
        }}
      />
      <div className="player-bar" role="toolbar" aria-label="Player controls">
        <BarButton label={paused ? "Play" : "Pause"} keyName="k" onClick={togglePlay}>
          {paused ? <path d="M8 5v14l11-7z" /> : <path d="M6 5h4v14H6zM14 5h4v14h-4z" />}
        </BarButton>
        <BarButton label={status.muted ? "Unmute" : "Mute"} keyName="m" onClick={toggleMute}>
          <path d="M4 9v6h4l5 4V5L8 9z" />
          {status.muted ? (
            <path d="M16 9l5 6M21 9l-5 6" className="stroke" />
          ) : (
            <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" className="stroke" />
          )}
        </BarButton>
        <input
          id="volume"
          className="player-volume"
          type="range"
          min="0"
          max="1"
          step={VOLUME_STEP}
          value={volume}
          aria-label="Volume"
          aria-valuetext={`${Math.round(volume * 100)}%`}
          onChange={(event) => setVolume(Number(event.currentTarget.value))}
        />
        {recording || liveRecording ? (
          <input
            className="player-seek"
            type="range"
            min="0"
            max={Math.max(recording ? mediaDuration : (liveRecording?.duration_ms ?? 0) / 1000, 0)}
            step="0.1"
            value={
              recording
                ? Math.min(mediaPosition, mediaDuration)
                : (liveRecording?.duration_ms ?? 0) / 1000
            }
            aria-label="Seek"
            aria-valuetext={
              recording
                ? `${Math.round(mediaPosition)} seconds`
                : `${Math.round((liveRecording?.duration_ms ?? 0) / 1000)} seconds`
            }
            style={
              {
                "--buffered": `${
                  mediaDuration
                    ? (bufferedEnd / mediaDuration) * 100
                    : liveRecording?.duration_ms
                      ? 100
                      : 0
                }%`,
              } as CSSProperties
            }
            onChange={(event) => {
              const position = Number(event.currentTarget.value);
              if (!recording && liveRecording) {
                const edge = liveRecording.duration_ms / 1000;
                if (position >= edge - 1) onLive?.();
                else onRewind?.(position);
                return;
              }
              const video = container.current?.querySelector("video");
              if (video) {
                video.currentTime = position;
              }
              if (
                recording?.live &&
                liveRecording &&
                position >= liveRecording.duration_ms / 1000 - 1
              ) {
                onLive?.();
              }
              changed();
            }}
          />
        ) : (
          <span className="player-live" data-live={live || undefined}>
            LIVE
          </span>
        )}
        {recording?.live && (
          <button
            type="button"
            className="player-live"
            data-live={
              mediaPosition >= (liveRecording?.duration_ms ?? recording.duration_ms) / 1000 - 1 ||
              undefined
            }
            onClick={() => onLive?.()}
            aria-label="Return to live"
          >
            LIVE
          </button>
        )}
        {!recording && liveRecording && (
          <button
            type="button"
            className="player-live"
            data-live
            onClick={() => onLive?.()}
            aria-label="Return to live"
          >
            LIVE
          </button>
        )}
        {recording && (
          // Where the picture is and how long the recording runs, as on a video site.
          <span className="player-time">
            {formatDuration(Math.min(mediaPosition, mediaDuration) * 1000)} /{" "}
            {formatDuration(mediaDuration * 1000)}
          </span>
        )}
        <span className="player-gap" />
        <div className="player-settings">
          <BarButton
            label={settings ? "Close settings" : "Settings"}
            keyName=""
            onClick={() => setSettings((open) => !open)}
          >
            <path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z" className="stroke" />
            <path
              d="M19 12l2-1-2-4-2 1-2-1V5h-5v2L8 8 6 7l-2 4 2 1v2l-2 1 2 4 2-1 2 1v2h5v-2l2-1 2 1 2-4-2-1z"
              className="stroke"
            />
          </BarButton>
          {settings && (
            <div className="player-settings-menu" role="menu" aria-label="Player settings">
              <fieldset>
                <legend>Quality</legend>
                <label>
                  <input
                    type="radio"
                    name="quality"
                    checked={pinnedRung === undefined}
                    onChange={() => {
                      setPinnedRung(undefined);
                      player?.setRung(undefined);
                    }}
                  />
                  Auto
                </label>
                {status.rungs.map((rung) => (
                  <label key={rung.id}>
                    <input
                      type="radio"
                      name="quality"
                      checked={pinnedRung === rung.id}
                      onChange={() => {
                        setPinnedRung(rung.id);
                        player?.setRung(rung);
                      }}
                    />
                    {rung.height ? `${rung.height}p` : rung.id}
                  </label>
                ))}
              </fieldset>
              {!recording && (
                <fieldset>
                  <legend>Playback speed</legend>
                  <button
                    type="button"
                    disabled={
                      status.latency !== undefined &&
                      status.latency.ms <= status.latency.targetMs + 250
                    }
                    onClick={() => {
                      const next = speed === 1 ? 1.25 : speed === 1.25 ? 0.75 : 1;
                      setSpeed(next);
                      player?.setPlaybackRate(next);
                    }}
                  >
                    {speed}x
                  </button>
                </fieldset>
              )}
              {recording && (
                <fieldset>
                  <legend>Playback speed</legend>
                  {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
                    <label key={rate}>
                      <input
                        type="radio"
                        name="speed"
                        checked={speed === rate}
                        onChange={() => {
                          setSpeed(rate);
                          const video = container.current?.querySelector("video");
                          if (video) video.playbackRate = rate;
                        }}
                      />
                      {rate}x
                    </label>
                  ))}
                </fieldset>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={stats}
                  onChange={(event) => {
                    setStats(event.currentTarget.checked);
                    onStats?.(event.currentTarget.checked);
                  }}
                />
                Stats for nerds
              </label>
            </div>
          )}
        </div>
        {document.pictureInPictureEnabled && (
          <BarButton
            label={pip ? "Leave picture in picture" : "Picture in picture"}
            keyName="i"
            onClick={togglePip}
          >
            <path d="M3 5h18v14H3z" className="stroke" />
            <path d="M12 12h7v5h-7z" />
          </BarButton>
        )}
        {onTheater && (
          <BarButton
            label={theater ? "Leave theater mode" : "Theater mode"}
            keyName="t"
            onClick={onTheater}
          >
            <path d="M3 5h18v14H3zM15 5v14" className="stroke" />
          </BarButton>
        )}
        <BarButton
          label={fullscreen ? "Leave full screen" : "Full screen"}
          keyName="f"
          onClick={toggleFullscreen}
        >
          {fullscreen ? (
            <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" className="stroke" />
          ) : (
            <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" className="stroke" />
          )}
        </BarButton>
      </div>
    </div>
  );
}

function BarButton({
  label,
  keyName,
  onClick,
  children,
}: {
  label: string;
  keyName?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="player-button"
      aria-label={label}
      aria-keyshortcuts={keyName || undefined}
      title={keyName ? `${label} (${keyName})` : label}
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        {children}
      </svg>
    </button>
  );
}

/** Whether a key press belongs to a field the viewer is typing in, or to an open dialog. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest("dialog, [role=dialog]")) return true;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && target.type !== "range";
}

function seekMedia(container: RefObject<HTMLDivElement | null>, seconds: number): void {
  const video = container.current?.querySelector("video");
  if (!video) return;
  video.currentTime = Math.min(
    Math.max(0, video.currentTime + seconds),
    Number.isFinite(video.duration) ? video.duration : 0,
  );
}

/**
 * Opens or closes picture in picture. The fallback tier draws into a video element; the live
 * tier draws into a canvas, which is passed through a video element made for the purpose.
 */
async function pictureInPicture(container: HTMLElement, shown: (on: boolean) => void) {
  if (document.pictureInPictureElement) {
    await document.exitPictureInPicture();
    return;
  }
  // Engines started behind the one on screen sit in invisible layers.
  const picture = [...container.querySelectorAll<HTMLElement>("video, canvas")].find(
    (element) => element.parentElement && getComputedStyle(element.parentElement).opacity !== "0",
  );
  let video: HTMLVideoElement;
  let done = () => {};
  if (picture instanceof HTMLVideoElement) {
    video = picture;
  } else if (picture instanceof HTMLCanvasElement) {
    const stream = picture.captureStream();
    video = document.createElement("video");
    video.muted = true;
    video.srcObject = stream;
    video.style.cssText = "position: fixed; width: 1px; height: 1px; opacity: 0";
    document.body.append(video);
    await video.play();
    done = () => {
      for (const track of stream.getTracks()) track.stop();
      video.remove();
    };
  } else {
    return;
  }
  video.addEventListener(
    "leavepictureinpicture",
    () => {
      shown(false);
      done();
    },
    { once: true },
  );
  try {
    await video.requestPictureInPicture();
    shown(true);
  } catch (error) {
    done();
    throw error;
  }
}

// The page of one clip: its HLS playlist from controld, which plays byte ranges of the
// recording, and links to its channel and its whole broadcast.

import type { ILogger } from "hls.js";
import { useEffect, useRef, useState } from "react";
import { type Clip, clipTitle } from "../clips.ts";
import { endAtLastFragments } from "../ending.ts";
import { formatDuration, pastBroadcasts, vodPage } from "../past.ts";
import "../styles/clip.css";
import { ClipRename } from "./ClipRename.tsx";
import { ShareControl } from "./ShareControl.tsx";
import { Shell } from "./Shell.tsx";
import { ReportMenu } from "./watch/ReportMenu.tsx";

type Loaded =
  | { kind: "loading" }
  // The server has no such clip, or would not say.
  | { kind: "missing"; message: string }
  | { kind: "ready"; clip: Clip };

export function ClipPage() {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const [status, setStatus] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  // Where the clip starts in its recording; undefined when the recording is not listed.
  const [fullBroadcast, setFullBroadcast] = useState<string | undefined>();

  useEffect(() => {
    const controller = new AbortController();
    async function load(): Promise<void> {
      const id = new URLSearchParams(location.search).get("id") ?? "";
      const response = await fetch(`/api/clips/${encodeURIComponent(id)}`, {
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setLoaded({ kind: "missing", message: body.error ?? `no such clip (${response.status})` });
        return;
      }
      setLoaded({ kind: "ready", clip: body });
    }
    load().catch((error: Error) => {
      if (!controller.signal.aborted) setStatus(`cannot play: ${error.message}`);
    });
    return () => controller.abort();
  }, []);

  const clip = loaded.kind === "ready" ? loaded.clip : undefined;

  useEffect(() => {
    if (clip) document.title = `${clip.title || `${clip.broadcast} clip`} by ${clip.by}`;
  }, [clip]);

  useEffect(() => {
    if (!clip) return;
    let current = true;
    const stream = clip.broadcast.split("/")[0] ?? clip.broadcast;
    pastBroadcasts(stream)
      .then((recordings) => {
        const recording = recordings?.find((item) => item.id === clip.recording);
        if (!current || !recording) return;
        const from = Date.parse(recording.started_at ?? "");
        const at = Date.parse(clip.started_at ?? "");
        const seconds = Number.isNaN(from) || Number.isNaN(at) ? 0 : (at - from) / 1000;
        setFullBroadcast(vodPage(clip.broadcast, clip.recording, seconds));
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [clip]);

  useEffect(() => {
    const element = video.current;
    if (!clip || !element) return;
    let stopped = false;
    let destroy: (() => void) | undefined;
    async function play(video: HTMLVideoElement, { playlist }: Clip): Promise<void> {
      const { default: HlsClass } = await import("hls.js");
      if (stopped) return;
      if (HlsClass.isSupported()) {
        // The end-to-end test sets a logger to read what hls.js does; pages otherwise log nothing.
        const test = (window as { hlsTest?: { debug: ILogger; hls?: unknown } }).hlsTest;
        const hls = new HlsClass(test ? { debug: test.debug } : {});
        if (test) test.hls = hls;
        destroy = () => hls.destroy();
        hls.on(HlsClass.Events.ERROR, (_, data) => {
          if (data.fatal) setStatus(`cannot play: ${data.details}`);
        });
        endAtLastFragments(hls, HlsClass.Events, video);
        hls.loadSource(playlist);
        hls.attachMedia(video);
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = playlist;
      } else {
        setStatus("this browser cannot play HLS");
        return;
      }
      video.play().catch(() => {
        // Browsers may refuse to start before the viewer interacts; the controls are there.
      });
    }
    play(element, clip).catch((error: Error) => setStatus(`cannot play: ${error.message}`));
    return () => {
      stopped = true;
      destroy?.();
    };
  }, [clip]);

  const channel = clip?.broadcast.split("/")[0]?.replace(/\.hang$/, "");
  const channelPage = clip && `/?${new URLSearchParams({ broadcast: clip.broadcast })}`;

  return (
    <Shell>
      <div className="clip">
        <h1 id="clip-title">{clip ? clipTitle(clip) : "Clip"}</h1>
        {loaded.kind === "loading" && <p>loading</p>}
        {loaded.kind === "missing" && <p>{loaded.message}</p>}
        {loaded.kind !== "missing" && (
          <div className="clip-player">
            <video ref={video} controls muted playsInline />
          </div>
        )}
        <p>
          <output>{status}</output>
        </p>
        {clip?.can_rename && (
          <ClipRename
            clip={clip}
            onRenamed={(renamed) => setLoaded({ kind: "ready", clip: renamed })}
          />
        )}
        {clip && (
          <p className="clip-share">
            <ShareControl
              url={() => location.href}
              label="Copy link"
              title={`${channel} clip by ${clip.by}`}
            />
            <ReportMenu target={{ type: "clip", id: clip.id }} subject="this clip" />
          </p>
        )}
        {clip && (
          <dl className="clip-details">
            <dt>Channel</dt>
            <dd>
              <a id="clip-channel" href={channelPage}>
                {channel}
              </a>
            </dd>
            <dt>Clipped by</dt>
            <dd id="clip-by">{clip.by}</dd>
            <dt>Date</dt>
            <dd id="clip-date">
              {new Date(clip.created_at).toLocaleDateString(undefined, { dateStyle: "medium" })}
            </dd>
            <dt>Views</dt>
            <dd id="clip-views">{clip.views.toLocaleString()}</dd>
            <dt>Length</dt>
            <dd>{formatDuration(clip.duration_ms)}</dd>
            {clip.category && (
              <>
                <dt>Category</dt>
                <dd>{clip.category}</dd>
              </>
            )}
          </dl>
        )}
        {fullBroadcast && (
          <p>
            {/* Without the recording the clip still plays, but there is nothing to link to. */}
            <a id="clip-broadcast" href={fullBroadcast}>
              Watch the full broadcast from this moment
            </a>
          </p>
        )}
      </div>
    </Shell>
  );
}

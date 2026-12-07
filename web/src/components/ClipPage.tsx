// The page of one clip: its HLS playlist from controld, which plays byte ranges of the
// recording, and links to its channel and its whole broadcast.

import type { ILogger } from "hls.js";
import { useEffect, useRef, useState } from "react";
import type { Clip } from "../clips.ts";
import { endAtLastFragments } from "../ending.ts";
import { formatDuration, vodPage } from "../past.ts";
import "../styles/clip.css";
import { Shell } from "./Shell.tsx";

type Loaded =
  | { kind: "loading" }
  // The server has no such clip, or would not say.
  | { kind: "missing"; message: string }
  | { kind: "ready"; clip: Clip };

export function ClipPage() {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const [status, setStatus] = useState("");
  const video = useRef<HTMLVideoElement>(null);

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
    if (clip) document.title = `${clip.broadcast} clip by ${clip.by}`;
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

  let about = "loading";
  if (loaded.kind === "missing") about = loaded.message;
  if (clip) {
    const started = clip.started_at ? ` from ${new Date(clip.started_at).toLocaleString()}` : "";
    about = `${clip.broadcast}${started} · ${formatDuration(clip.duration_ms)} · clipped by ${clip.by}`;
  }

  return (
    <Shell>
      <div className="clip">
        <h1>Clip</h1>
        <p>{about}</p>
        {loaded.kind !== "missing" && (
          <div className="clip-player">
            <video ref={video} controls muted playsInline />
          </div>
        )}
        <p>
          <output>{status}</output>
        </p>
        {clip && (
          <p>
            <a href={`/?${new URLSearchParams({ broadcast: clip.broadcast })}`}>The channel</a>
            {" · "}
            {/* A clip of a live stream is listed with the past broadcasts once the stream ends. */}
            <a href={vodPage(clip.broadcast, clip.recording)}>The whole broadcast</a>
          </p>
        )}
      </div>
    </Shell>
  );
}

// The page of one clip: its HLS playlist from controld, which plays byte ranges of the recording.
import type { ILogger } from "hls.js";
import type { Clip } from "./clips.ts";
import { element } from "./dom.ts";
import { endAtLastFragments } from "./ending.ts";
import { formatDuration, vodPage } from "./past.ts";

const video = element<HTMLVideoElement>("video");
const about = element("about");
const status = element<HTMLOutputElement>("status");

async function start(): Promise<void> {
  const id = new URLSearchParams(location.search).get("id") ?? "";
  const response = await fetch(`/api/clips/${encodeURIComponent(id)}`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    about.textContent = body.error ?? `no such clip (${response.status})`;
    video.hidden = true;
    return;
  }
  const clip: Clip = body;
  const started = clip.started_at ? ` from ${new Date(clip.started_at).toLocaleString()}` : "";
  about.textContent = `${clip.broadcast}${started} · ${formatDuration(clip.duration_ms)} · clipped by ${clip.by}`;
  document.title = `${clip.broadcast} clip by ${clip.by}`;
  element<HTMLAnchorElement>("channel").href =
    `/?${new URLSearchParams({ broadcast: clip.broadcast })}`;
  // A clip of a live stream is listed with the past broadcasts once the stream ends.
  element<HTMLAnchorElement>("broadcast").href = vodPage(clip.broadcast, clip.recording);
  element("links").hidden = false;

  const { default: HlsClass } = await import("hls.js");
  if (HlsClass.isSupported()) {
    // The end-to-end test sets a logger to read what hls.js does; pages otherwise log nothing.
    const test = (window as { hlsTest?: { debug: ILogger; hls?: unknown } }).hlsTest;
    const hls = new HlsClass(test ? { debug: test.debug } : {});
    if (test) test.hls = hls;
    hls.on(HlsClass.Events.ERROR, (_, data) => {
      if (data.fatal) status.textContent = `cannot play: ${data.details}`;
    });
    endAtLastFragments(hls, HlsClass.Events, video);
    hls.loadSource(clip.playlist);
    hls.attachMedia(video);
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = clip.playlist;
  } else {
    status.textContent = "this browser cannot play HLS";
    return;
  }
  video.play().catch(() => {
    // Browsers may refuse to start before the viewer interacts; the controls are there.
  });
}

start().catch((error: Error) => {
  status.textContent = `cannot play: ${error.message}`;
});

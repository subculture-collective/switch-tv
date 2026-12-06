// The page that plays a finished broadcast: its HLS VOD playlist from controld, and its chat
// replayed in step with the picture. See web/chat/README.md and control/README.md.
import { Centrifuge } from "centrifuge";
import type Hls from "hls.js";
import { loadReplay, type ReplayMessage, reached } from "../chat/replay.ts";
import { createClip, MAX_CLIP_MS, showClip, signedIn } from "./clips.ts";
import { chatConfig } from "./config.ts";
import { element } from "./dom.ts";
import { endAtLastFragments } from "./ending.ts";
import { formatDuration, pastBroadcasts } from "./past.ts";

const video = element<HTMLVideoElement>("video");
const status = element<HTMLOutputElement>("status");
const chatStatus = element("chat-status");
const chatLog = element<HTMLUListElement>("chat-log");

const query = new URLSearchParams(location.search);
const broadcast = query.get("broadcast") ?? "";
const recordingId = query.get("recording") ?? "";
element<HTMLAnchorElement>("back").href = `/?${new URLSearchParams({ broadcast })}`;

let hls: Hls | undefined;

/** Capture time of the frame on screen, in Unix milliseconds, from the playlist's dates. */
function frameTime(): number | undefined {
  if (hls) return hls.playingDate?.getTime();
  // Safari's own HLS: the date of the first segment. The playlist's segments run up to the
  // next one's start, so the position adds to it as it does to the capture times.
  const start = (video as HTMLVideoElement & { getStartDate?: () => Date }).getStartDate?.();
  const ms = start?.getTime();
  return ms !== undefined && Number.isFinite(ms) ? ms + video.currentTime * 1000 : undefined;
}

async function start(): Promise<void> {
  const recordings = await pastBroadcasts(broadcast);
  const recording = recordings?.find((r) => r.id === recordingId);
  if (!recording) {
    status.textContent = "no such past broadcast";
    chatStatus.textContent = "";
    return;
  }
  const started = recording.started_at ? new Date(recording.started_at) : undefined;
  const label = `${started ? started.toLocaleString() : recording.id} · ${formatDuration(recording.duration_ms)}`;
  document.title = `${broadcast} ${label}`;
  const showStatus = () => {
    status.textContent = `${label} · at ${formatDuration(video.currentTime * 1000)}`;
  };
  video.addEventListener("timeupdate", showStatus);
  showStatus();

  const { default: HlsClass } = await import("hls.js");
  if (HlsClass.isSupported()) {
    hls = new HlsClass();
    hls.on(HlsClass.Events.ERROR, (_, data) => {
      if (data.fatal) status.textContent = `cannot play: ${data.details}`;
    });
    endAtLastFragments(hls, HlsClass.Events, video);
    hls.loadSource(recording.playlist);
    hls.attachMedia(video);
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = recording.playlist;
  } else {
    status.textContent = "this browser cannot play HLS";
    return;
  }
  video.play().catch(() => {
    // Browsers may refuse to start before the viewer interacts; the controls are there.
  });
  void offerClips();

  if (!started) {
    chatStatus.textContent = "no chat replay: the broadcast has no capture clock";
    return;
  }
  void replayChat(started.getTime(), started.getTime() + recording.duration_ms);
}

/** Signed-in viewers may clip up to 60 s from the position on screen. */
async function offerClips(): Promise<void> {
  if (!(await signedIn())) return;
  element("clipping").hidden = false;
  const button = element<HTMLButtonElement>("clip");
  const length = element<HTMLInputElement>("clip-length");
  button.addEventListener("click", () => {
    button.disabled = true;
    const seconds = Math.min(Math.max(Number(length.value) || 30, 1), MAX_CLIP_MS / 1000);
    const made = createClip({
      broadcast,
      recording: recordingId,
      start_ms: Math.round(video.currentTime * 1000),
      duration_ms: Math.round(seconds * 1000),
    });
    void showClip(element("clip-result"), made).finally(() => {
      button.disabled = false;
    });
  });
}

async function replayChat(fromMs: number, toMs: number): Promise<void> {
  const { gatewayUrl, channel } = chatConfig(import.meta.env, location.search);
  const client = new Centrifuge(gatewayUrl);
  client.connect();
  let messages: ReplayMessage[];
  try {
    messages = await loadReplay((method, data) => client.rpc(method, data), channel, fromMs, toMs);
  } catch (error) {
    chatStatus.textContent = `chat replay failed: ${(error as { message: string }).message}`;
    return;
  } finally {
    client.disconnect();
  }
  chatStatus.textContent = `${messages.length} messages in ${channel}`;

  // The log holds the first `shown` messages; seeking back removes the later ones again.
  let shown = 0;
  setInterval(() => {
    // Before the player dates a frame, the position from the recording's start stands in:
    // the playlist runs on with the capture times.
    const due = reached(messages, frameTime() ?? fromMs + video.currentTime * 1000);
    if (due === shown) return;
    const atEnd = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 4;
    while (shown > due) {
      chatLog.lastElementChild?.remove();
      shown--;
    }
    for (; shown < due; shown++) {
      const message = messages[shown];
      const item = document.createElement("li");
      item.dataset.id = message.id;
      item.dataset.receivedAt = String(message.received_at_ms);
      const time = new Date(message.received_at_ms).toLocaleTimeString();
      item.textContent = `${time} ${message.user}: ${message.text}`;
      chatLog.append(item);
    }
    if (atEnd) chatLog.scrollTop = chatLog.scrollHeight;
  }, 100);
}

start().catch((error: Error) => {
  status.textContent = `cannot play: ${error.message}`;
});

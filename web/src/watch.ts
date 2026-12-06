import { joinChat } from "../chat/panel.ts";
import { createPlayer, reportQoE } from "../player/index.ts";
import { createClip, MAX_LIVE_CLIP_MS, showClip, signedIn } from "./clips.ts";
import { chatConfig, watchConfig } from "./config.ts";
import { element } from "./dom.ts";
import { frontRowSeats } from "./frontrow.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { showPastBroadcasts } from "./past.ts";
import { relaySession } from "./session.ts";

const playButton = element<HTMLButtonElement>("play");
const muteButton = element<HTMLButtonElement>("mute");
const volume = element<HTMLInputElement>("volume");
const status = element<HTMLOutputElement>("status");
const frontRowButton = element<HTMLButtonElement>("front-row");

const config = watchConfig(import.meta.env, location.search);
const player = createPlayer(element("player"), {
  broadcast: config.broadcast,
  ...("sessionUrl" in config
    ? { session: relaySession(config.sessionUrl, config.broadcast) }
    : { relayUrl: config.relayUrl }),
  muted: true,
  volume: Number(volume.value),
  // The front row needs the control plane, which a page with relay tokens has.
  ...("sessionUrl" in config && {
    frontRow: frontRowSeats("/api/stage/front-row", config.broadcast),
  }),
});
// Before any other listener, so the reporter sees the start.
reportQoE(player, { url: "/api/qoe", broadcast: config.broadcast });

// Chat waits for the picture: each message shows when the frame on screen passes it.
void joinChat(
  chatConfig(import.meta.env, location.search),
  {
    status: element("chat-status"),
    log: element("chat-log"),
    dropped: element("chat-dropped"),
    form: element("chat-send"),
    input: element("chat-text"),
  },
  () => player.wallClock?.getTime(),
);

playButton.addEventListener("click", () => {
  if (player.paused) player.play();
  else player.pause();
  playButton.textContent = player.paused ? "Play" : "Pause";
  showStatus();
});
muteButton.addEventListener("click", () => {
  player.muted = !player.muted;
  muteButton.textContent = player.muted ? "Unmute" : "Mute";
});
volume.addEventListener("input", () => {
  player.volume = Number(volume.value);
});

let problem = "";

function showStatus(): void {
  const { tier, rung, latency, paused } = player;
  const parts: string[] = [tier];
  if (rung?.height) parts.push(`${rung.height}p`);
  if (paused) parts.push("paused");
  else if (latency) parts.push(`${(latency.ms / 1000).toFixed(2)} s behind live`);
  if (problem) parts.push(problem);
  status.textContent = parts.join(" · ");
}

player.on("tier", ({ tier }) => {
  if (tier === "stage") {
    frontRowButton.textContent = "Leave the front row";
    frontRowButton.disabled = false;
    frontRowButton.hidden = false;
  } else if (frontRowButton.textContent === "Leave the front row") {
    frontRowButton.hidden = true;
  }
  showStatus();
});
player.on("frontRow", ({ available }) => {
  if (player.tier === "stage") return;
  frontRowButton.textContent = "Watch from the front row";
  frontRowButton.disabled = false;
  frontRowButton.hidden = !available;
});
frontRowButton.addEventListener("click", () => {
  if (player.tier === "stage") {
    player.leaveFrontRow();
    return;
  }
  frontRowButton.disabled = true;
  player.joinFrontRow().catch((error: Error) => {
    frontRowButton.hidden = true;
    problem = error.message;
    showStatus();
  });
});
player.on("rung", showStatus);
player.on("latency", () => {
  // A picture is playing again, so an earlier failure is over.
  problem = "";
  showStatus();
});
player.on("error", (error) => {
  problem = error.message;
  showStatus();
});

startHeartbeat({
  broadcast: watchConfig(import.meta.env, location.search).broadcast,
  watching: () => !player.paused,
});

// A ladder such as live.hang/transcode.hang is recorded under its stream, live.hang.
const stream = config.broadcast.split("/")[0];
void showPastBroadcasts(element("past"), element("past-list"), stream);

// Signed-in viewers may clip the last 30 s, up to the frame on their screen.
const clipButton = element<HTMLButtonElement>("clip");
void signedIn().then((yes) => {
  clipButton.hidden = !yes;
});
clipButton.addEventListener("click", () => {
  clipButton.disabled = true;
  const made = createClip({
    broadcast: stream,
    duration_ms: MAX_LIVE_CLIP_MS,
    at_ms: player.wallClock?.getTime(),
  });
  void showClip(element("clip-result"), made).finally(() => {
    clipButton.disabled = false;
  });
});

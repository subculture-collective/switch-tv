import { joinChat } from "../chat/panel.ts";
import { createPlayer, reportQoE } from "../player/index.ts";
import { chatConfig, watchConfig } from "./config.ts";
import { element } from "./dom.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { relaySession } from "./session.ts";

const playButton = element<HTMLButtonElement>("play");
const muteButton = element<HTMLButtonElement>("mute");
const volume = element<HTMLInputElement>("volume");
const status = element<HTMLOutputElement>("status");

const config = watchConfig(import.meta.env, location.search);
const player = createPlayer(element("player"), {
  broadcast: config.broadcast,
  ...("sessionUrl" in config
    ? { session: relaySession(config.sessionUrl, config.broadcast) }
    : { relayUrl: config.relayUrl }),
  muted: true,
  volume: Number(volume.value),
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

player.on("tier", showStatus);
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

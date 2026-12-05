import { createPlayer } from "../player/index.ts";
import { watchConfig } from "./config.ts";

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`watch page has no #${id} element`);
  return found as T;
}

const playButton = element<HTMLButtonElement>("play");
const muteButton = element<HTMLButtonElement>("mute");
const volume = element<HTMLInputElement>("volume");
const status = element<HTMLOutputElement>("status");

const player = createPlayer(element("player"), {
  ...watchConfig(import.meta.env, location.search),
  muted: true,
  volume: Number(volume.value),
});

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

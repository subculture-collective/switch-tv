import "@moq/watch/element";
import { watchConfig } from "./config.ts";

const player = document.querySelector("moq-watch");
if (!player) throw new Error("watch page has no <moq-watch> element");

const { relayUrl, broadcast } = watchConfig(import.meta.env);
player.setAttribute("url", relayUrl);
player.setAttribute("name", broadcast);

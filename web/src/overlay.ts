// overlay.html: the chat for an OBS browser source. Transparent, with no composer or controls,
// and no login: it reads as a guest. Messages show as they arrive, not held for the picture.
// It is plain DOM, not React, to stay under the script budget (scripts/check-budget.mjs). Text
// is only ever put in as text, never as HTML.
import { emojiByShortcode, hasShortcode, subscribeEmoji } from "../chat/emoji.ts";
import { loadEmotes } from "../chat/emotes.ts";
import { BADGES } from "../chat/identity.ts";
import { overlayOptions } from "../chat/overlay.ts";
import { type ChatLine, ChatRoom } from "../chat/room.ts";
import { tokenize } from "../chat/tokens.ts";
import { chatConfig } from "./config.ts";
import type { Emote } from "./emotes.ts";
import "./styles/zaal.css";
import "./styles/chat.css";
import "./styles/overlay.css";

const SVG = "http://www.w3.org/2000/svg";

const log = document.getElementById("overlay");
if (!log) throw new Error("page has no #overlay element");

const options = overlayOptions(location.search);
if ("problem" in options) {
  log.className = "overlay-problem";
  log.textContent = options.problem;
} else {
  start(log, options.size, options.fade);
}

function start(log: HTMLElement, size: number, fade: number): void {
  document.documentElement.style.setProperty("--overlay-size", `${size}px`);
  const config = chatConfig(import.meta.env, location.search);
  const room = new ChatRoom(config, undefined, { guest: true });

  const rows = new Map<string, { line: ChatLine; row: HTMLElement; text: HTMLElement }>();
  // Rows that faded, or were pushed off the top; they do not come back.
  const gone = new Set<string>();
  let emotes: ReadonlyMap<string, Emote> | undefined;

  const retire = (id: string) => {
    gone.add(id);
    rows.get(id)?.row.remove();
    rows.delete(id);
  };

  // Keeps the rows that fit: the oldest leave at the top. The newest stays, however tall.
  const fit = () => {
    while (log.childElementCount > 1) {
      const oldest = log.firstElementChild as HTMLElement;
      if (oldest.getBoundingClientRect().top >= 0) return;
      retire(oldest.dataset.id ?? "");
    }
  };

  const fill = ({ line, text }: { line: ChatLine; text: HTMLElement }) => {
    text.replaceChildren(
      ...tokenize(line.text, { emoji: emojiByShortcode(), emotes }).map((token) => {
        if (token.kind === "emoji") return token.emoji;
        if (token.kind !== "emote") return token.text;
        const { emote } = token;
        const image = new Image(emote.width, emote.height);
        image.className = "chat-emote";
        image.alt = image.title = emote.code;
        image.onload = fit;
        // An image that does not load shows as its code.
        image.onerror = () => image.replaceWith(emote.code);
        image.src = emote.url;
        return image;
      }),
    );
  };
  const fillAll = () => {
    for (const shown of rows.values()) fill(shown);
    fit();
  };

  const create = (line: ChatLine) => {
    const row = document.createElement("div");
    row.className = "overlay-row";
    row.dataset.id = line.id;
    for (const badge of line.badges) {
      const mark = document.createElement("span");
      mark.className = `chat-badge ${badge}`;
      mark.setAttribute("role", "img");
      mark.setAttribute("aria-label", BADGES[badge].label);
      const svg = document.createElementNS(SVG, "svg");
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS(SVG, "path");
      path.setAttribute("d", BADGES[badge].path);
      svg.append(path);
      mark.append(svg);
      row.append(mark);
    }
    const user = document.createElement("span");
    user.className = "chat-user";
    user.style.color = `var(--name-${line.color})`;
    user.textContent = line.user;
    const text = document.createElement("span");
    text.className = "chat-text";
    row.append(user, ": ", text);
    if (fade > 0) {
      row.classList.add("fades");
      row.style.animationDelay = `${fade}s`;
    }
    const shown = { line, row, text };
    rows.set(line.id, shown);
    fill(shown);
    // Listeners are kept in a set, so asking again for each such row adds none and retries a
    // catalogue that failed to load.
    if (hasShortcode(line.text)) subscribeEmoji(fillAll);
    return row;
  };

  const render = () => {
    // A held message is the sender's own, so a guest has none. The panel keeps a deleted one as a
    // placeholder; here it goes.
    const lines = room
      .getState()
      .lines.filter((line) => !line.pending && !line.deleted && !gone.has(line.id));
    const ids = new Set(lines.map((line) => line.id));
    for (const id of rows.keys()) if (!ids.has(id)) retire(id);
    lines.forEach((line, index) => {
      const row = rows.get(line.id)?.row ?? create(line);
      if (log.children[index] !== row) log.insertBefore(row, log.children[index] ?? null);
    });
    fit();
  };

  log.addEventListener("animationend", (event) => {
    const row = event.target as HTMLElement;
    if (row.dataset.id) retire(row.dataset.id);
  });
  addEventListener("resize", fit);
  room.subscribe(render);
  loadEmotes(config.channel).then(
    (loaded) => {
      emotes = loaded;
      fillAll();
    },
    // The control plane is down: the codes stay text.
    () => {},
  );
  void room.start();
}

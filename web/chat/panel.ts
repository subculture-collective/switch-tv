// The chat panel for pages that are not React yet (the watch page): renders a ChatRoom into
// existing elements. React pages use components/ChatPanel.tsx.
import type { ChatConfig } from "../src/config.ts";
import { ChatRoom, lineText } from "./room.ts";

export interface ChatElements {
  status: HTMLElement;
  log: HTMLUListElement;
  /** Says how many messages a busy channel's batches left out. */
  dropped: HTMLElement;
  form: HTMLFormElement;
  input: HTMLInputElement;
}

/**
 * Joins the channel and runs the panel. `frameTime` gives the capture time of the video frame
 * on screen, in Unix milliseconds; see ChatRoom.
 */
export async function joinChat(
  config: ChatConfig,
  { status, log, dropped: droppedNote, form, input }: ChatElements,
  frameTime: () => number | undefined = () => undefined,
): Promise<void> {
  const room = new ChatRoom(config, frameTime);
  const items = new Map<string, HTMLLIElement>();

  room.subscribe(() => {
    const { status: text, lines, dropped, canSend } = room.getState();
    if (status.textContent !== text) status.textContent = text;
    for (const control of form.querySelectorAll<HTMLInputElement>("input, button")) {
      control.disabled = !canSend;
    }
    droppedNote.hidden = dropped === 0;
    droppedNote.textContent = `${dropped} messages not shown while chat was busy`;

    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
    const wanted = new Set(lines.map((line) => line.id));
    for (const [id, item] of items) {
      if (!wanted.has(id)) {
        item.remove();
        items.delete(id);
      }
    }
    let next: ChildNode | null = log.firstChild;
    for (const line of lines) {
      let item = items.get(line.id);
      if (!item) {
        item = document.createElement("li");
        item.dataset.id = line.id;
        item.dataset.receivedAt = String(line.receivedAtMs);
        item.textContent = lineText(line);
        if (line.pending) item.classList.add("pending");
        items.set(line.id, item);
      }
      if (item !== next) log.insertBefore(item, next);
      next = item.nextSibling;
    }
    if (atEnd) log.scrollTop = log.scrollHeight;
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = input.value;
    input.value = "";
    try {
      await room.send(text);
    } catch {
      input.value ||= text;
    }
  });

  await room.start();
}

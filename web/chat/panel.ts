// The chat panel, shared by the watch and chat pages. The messages and calls are
// described in deploy/chat/README.md, and holding them for the video in README.md.
import { openSession } from "../src/chat-session.ts";
import type { ChatConfig } from "../src/config.ts";
import { Hold } from "./hold.ts";

interface Message {
  id: string;
  user: string;
  text: string;
  received_at_ms: number;
  /** Held for review; only the sender gets it so marked. */
  pending?: boolean;
}

export interface ChatElements {
  status: HTMLElement;
  log: HTMLUListElement;
  /** Says how many messages a busy channel's batches left out. */
  dropped: HTMLElement;
  form: HTMLFormElement;
  input: HTMLInputElement;
}

/** How often held messages are checked against the picture. */
const TICK_MS = 50;

/**
 * Joins the channel and runs the panel. A signed-in account sends; a guest only reads.
 * `frameTime` gives the capture time of the video frame on screen, in Unix
 * milliseconds; each message waits for it to pass the message's server time. While it
 * gives undefined, messages show as they arrive.
 */
export async function joinChat(
  { gatewayUrl, channel }: ChatConfig,
  { status, log, dropped: droppedNote, form, input }: ChatElements,
  frameTime: () => number | undefined = () => undefined,
): Promise<void> {
  const { client, name } = await openSession(gatewayUrl);
  const sub = client.newSubscription(channel);
  for (const control of form.querySelectorAll<HTMLInputElement>("input, button")) {
    control.disabled = !name;
  }

  const seen = new Set<string>();
  // Remembered, as a deletion can arrive before the history that still holds the message,
  // or while the message is held for the picture.
  const deleted = new Set<string>();
  const held = new Hold<Message>();
  // The sender's own messages that wait for a moderator, shown at once and marked.
  const pending = new Set<string>();

  /** Takes a message once, whether it came live or from history. */
  function receive(message: Message): void {
    if (seen.has(message.id) || deleted.has(message.id)) return;
    if (message.pending) {
      if (!pending.has(message.id)) show(message);
      pending.add(message.id);
      return;
    }
    // Approved: it now waits for the picture like any other.
    if (pending.delete(message.id)) itemFor(message.id)?.remove();
    seen.add(message.id);
    held.add(message, performance.now());
  }

  const itemFor = (id: string) => log.querySelector(`li[data-id="${CSS.escape(id)}"]`);

  /** Removes a deleted or rejected message. */
  function remove(id: string): void {
    deleted.add(id);
    pending.delete(id);
    itemFor(id)?.remove();
  }

  /** Adds a message in server receive order, and follows the newest if it was in view. */
  function show(message: Message): void {
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
    const item = document.createElement("li");
    item.dataset.id = message.id;
    item.dataset.receivedAt = String(message.received_at_ms);
    const time = new Date(message.received_at_ms).toLocaleTimeString();
    item.textContent = `${time} ${message.user}: ${message.text}`;
    if (message.pending) {
      item.classList.add("pending");
      item.append(" (waiting for review)");
    }
    const later = [...log.children].find(
      (other) => Number((other as HTMLElement).dataset.receivedAt) > message.received_at_ms,
    );
    log.insertBefore(item, later ?? null);
    if (atEnd) log.scrollTop = log.scrollHeight;
  }

  function showDue(): void {
    for (const message of held.release(frameTime(), performance.now())) {
      if (!deleted.has(message.id)) show(message);
    }
  }

  setInterval(showDue, TICK_MS);

  const report = (what: string) => (event: { error: { message: string } }) => {
    status.textContent = `${what}: ${event.error.message}`;
  };

  client.on("disconnected", (event) => {
    status.textContent = `disconnected: ${event.reason}`;
  });
  client.on("error", report("connection error"));
  sub.on("error", report("channel error"));
  sub.on("subscribing", () => {
    status.textContent = "connecting";
  });
  // A busy channel's batches are samples; this counts what they left out.
  let dropped = 0;
  // A publication is a batch of messages or a moderator's action.
  sub.on("publication", ({ data }) => {
    if (data.type === "delete" || data.type === "reject") remove(data.id);
    if (data.type !== "batch") return;
    for (const message of data.messages as Message[]) receive(message);
    showDue();
    dropped += data.dropped;
    droppedNote.hidden = dropped === 0;
    droppedNote.textContent = `${dropped} messages not shown while chat was busy`;
  });
  // History is read after subscribing, so no message can fall between the two. This runs again
  // after a reconnect and fills the gap.
  sub.on("subscribed", async () => {
    try {
      const { data } = await client.rpc("chat:history", { channel });
      for (const id of data.deleted as string[]) remove(id);
      for (const message of data.messages as Message[]) receive(message);
      // The sender's own held messages; any approved meanwhile came in above.
      for (const message of data.pending as Message[]) receive(message);
      showDue();
      status.textContent = name
        ? `joined ${channel} as ${name}`
        : `reading ${channel}; sign in to send`;
    } catch (error) {
      status.textContent = `history failed: ${(error as { message: string }).message}`;
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = input.value;
    input.value = "";
    try {
      // Taken from the reply, as a busy channel's batch may leave it out.
      receive((await client.rpc("chat:send", { channel, text })).data);
      showDue();
    } catch (error) {
      input.value ||= text;
      status.textContent = `not sent: ${(error as { message: string }).message}`;
    }
  });

  sub.subscribe();
  client.connect();
}

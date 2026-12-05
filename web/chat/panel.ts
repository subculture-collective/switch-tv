// The chat panel, shared by the watch and chat pages. The messages and calls are
// described in deploy/chat/README.md, and holding them for the video in README.md.
import { Centrifuge } from "centrifuge";
import type { ChatConfig } from "../src/config.ts";
import { Hold } from "./hold.ts";

interface Message {
  id: string;
  user: string;
  text: string;
  received_at_ms: number;
}

export interface ChatElements {
  status: HTMLElement;
  log: HTMLUListElement;
  form: HTMLFormElement;
  input: HTMLInputElement;
}

/** How often held messages are checked against the picture. */
const TICK_MS = 50;

/**
 * Joins the channel and runs the panel. `frameTime` gives the capture time of the
 * video frame on screen, in Unix milliseconds; each message waits for it to pass the
 * message's server time. While it gives undefined, messages show as they arrive.
 */
export function joinChat(
  { gatewayUrl, channel, name }: ChatConfig,
  { status, log, form, input }: ChatElements,
  frameTime: () => number | undefined = () => undefined,
): void {
  const client = new Centrifuge(gatewayUrl, { data: { name } });
  const sub = client.newSubscription(channel);

  const seen = new Set<string>();
  const held = new Hold<Message>();

  /** Takes a message once, whether it came live or from history. */
  function receive(message: Message): void {
    if (seen.has(message.id)) return;
    seen.add(message.id);
    held.add(message, performance.now());
  }

  /** Adds a message in server receive order, and follows the newest if it was in view. */
  function show(message: Message): void {
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
    const item = document.createElement("li");
    item.dataset.receivedAt = String(message.received_at_ms);
    const time = new Date(message.received_at_ms).toLocaleTimeString();
    item.textContent = `${time} ${message.user}: ${message.text}`;
    const later = [...log.children].find(
      (other) => Number((other as HTMLElement).dataset.receivedAt) > message.received_at_ms,
    );
    log.insertBefore(item, later ?? null);
    if (atEnd) log.scrollTop = log.scrollHeight;
  }

  function showDue(): void {
    for (const message of held.release(frameTime(), performance.now())) show(message);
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
  sub.on("publication", (event) => {
    receive(event.data);
    showDue();
  });
  // History is read after subscribing, so no message can fall between the two. This runs again
  // after a reconnect and fills the gap.
  sub.on("subscribed", async () => {
    try {
      const { data } = await client.rpc("chat:history", { channel });
      for (const message of data.messages as Message[]) receive(message);
      showDue();
      status.textContent = `joined ${channel} as ${name}`;
    } catch (error) {
      status.textContent = `history failed: ${(error as { message: string }).message}`;
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = input.value;
    input.value = "";
    try {
      await client.rpc("chat:send", { channel, text });
    } catch (error) {
      input.value ||= text;
      status.textContent = `not sent: ${(error as { message: string }).message}`;
    }
  });

  sub.subscribe();
  client.connect();
}

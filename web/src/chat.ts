// A minimal chat page. The messages and calls are described in deploy/chat/README.md.
import { Centrifuge } from "centrifuge";
import { chatConfig } from "./config.ts";

interface Message {
  id: string;
  user: string;
  text: string;
  received_at_ms: number;
}

function element<T extends Element>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`chat page has no ${selector}`);
  return found;
}

const status = element<HTMLElement>("#status");
const log = element<HTMLUListElement>("#log");
const form = element<HTMLFormElement>("#send");
const input = element<HTMLInputElement>("#text");

const guest = `guest-${Math.floor(Math.random() * 10_000)}`;
const { gatewayUrl, channel, name } = chatConfig(import.meta.env, location.search, guest);
const client = new Centrifuge(gatewayUrl, { data: { name } });
const sub = client.newSubscription(channel);

const shown = new Set<string>();

/** Adds a message in server receive order, once, whether it came live or from history. */
function show(message: Message): void {
  if (shown.has(message.id)) return;
  shown.add(message.id);
  const item = document.createElement("li");
  item.dataset.receivedAt = String(message.received_at_ms);
  const time = new Date(message.received_at_ms).toLocaleTimeString();
  item.textContent = `${time} ${message.user}: ${message.text}`;
  const later = [...log.children].find(
    (other) => Number((other as HTMLElement).dataset.receivedAt) > message.received_at_ms,
  );
  log.insertBefore(item, later ?? null);
}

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
sub.on("publication", (event) => show(event.data));
// History is read after subscribing, so no message can fall between the two. This runs again
// after a reconnect and fills the gap.
sub.on("subscribed", async () => {
  try {
    const { data } = await client.rpc("chat:history", { channel });
    for (const message of data.messages as Message[]) show(message);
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

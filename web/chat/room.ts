// A stream's chat channel, without any page: joining, history, holding each message until the
// picture reaches it, moderators' deletions and sending. The React chat panel and the watch
// page render its state. The messages and calls are described in deploy/chat/README.md, and
// holding them for the video in README.md.
import type { Centrifuge, Subscription } from "centrifuge";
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

/** A message on screen. */
export interface ChatLine {
  id: string;
  user: string;
  text: string;
  /** The server's receive time, in Unix milliseconds; lines are in this order. */
  receivedAtMs: number;
  /** The sender's own message, waiting for a moderator. */
  pending: boolean;
}

export interface ChatState {
  status: string;
  lines: readonly ChatLine[];
  /** How many messages a busy channel's batches left out. */
  dropped: number;
  /** Signed in, so this viewer can send. */
  canSend: boolean;
}

/** How often held messages are checked against the picture. */
const TICK_MS = 50;

/**
 * One viewer's place in a channel. `frameTime` gives the capture time of the video frame on
 * screen, in Unix milliseconds; each message waits for it to pass the message's server time.
 * While it gives undefined, messages show as they arrive.
 */
export class ChatRoom {
  #state: ChatState = { status: "connecting", lines: [], dropped: 0, canSend: false };
  readonly #listeners = new Set<() => void>();
  readonly #seen = new Set<string>();
  // Remembered, as a deletion can arrive before the history that still holds the message,
  // or while the message is held for the picture.
  readonly #deleted = new Set<string>();
  readonly #held = new Hold<Message>();
  // The sender's own messages that wait for a moderator, shown at once and marked.
  readonly #pending = new Set<string>();
  #client: Centrifuge | undefined;
  #sub: Subscription | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  readonly config: ChatConfig;
  frameTime: () => number | undefined;

  constructor(config: ChatConfig, frameTime: () => number | undefined = () => undefined) {
    this.config = config;
    this.frameTime = frameTime;
  }

  getState = (): ChatState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Joins the channel. A signed-in account sends; a guest only reads. */
  async start(): Promise<void> {
    const { gatewayUrl, channel } = this.config;
    const { client, name } = await openSession(gatewayUrl);
    if (this.#stopped) return;
    this.#client = client;
    const sub = client.newSubscription(channel);
    this.#sub = sub;
    this.#set({ canSend: Boolean(name) });
    this.#timer = setInterval(() => this.#showDue(), TICK_MS);

    const report = (what: string) => (event: { error: { message: string } }) => {
      this.#set({ status: `${what}: ${event.error.message}` });
    };
    client.on("disconnected", (event) => this.#set({ status: `disconnected: ${event.reason}` }));
    client.on("error", report("connection error"));
    sub.on("error", report("channel error"));
    sub.on("subscribing", () => this.#set({ status: "connecting" }));
    // A publication is a batch of messages or a moderator's action. A busy channel's batches
    // are samples; `dropped` counts what they left out.
    sub.on("publication", ({ data }) => {
      if (data.type === "delete" || data.type === "reject") this.#remove(data.id);
      if (data.type !== "batch") return;
      for (const message of data.messages as Message[]) this.#receive(message);
      this.#showDue();
      this.#set({ dropped: this.#state.dropped + data.dropped });
    });
    // History is read after subscribing, so no message can fall between the two. This runs
    // again after a reconnect and fills the gap.
    sub.on("subscribed", async () => {
      try {
        const { data } = await client.rpc("chat:history", { channel });
        for (const id of data.deleted as string[]) this.#remove(id);
        for (const message of data.messages as Message[]) this.#receive(message);
        // The sender's own held messages; any approved meanwhile came in above.
        for (const message of data.pending as Message[]) this.#receive(message);
        this.#showDue();
        this.#set({
          status: name ? `joined ${channel} as ${name}` : `reading ${channel}; sign in to send`,
        });
      } catch (error) {
        this.#set({ status: `history failed: ${(error as { message: string }).message}` });
      }
    });
    sub.subscribe();
    client.connect();
  }

  /** Leaves the channel; the room cannot be started again. */
  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#sub?.removeAllListeners();
    this.#client?.removeAllListeners();
    this.#client?.disconnect();
  }

  /** Sends a message; on failure the status says why and the promise rejects. */
  async send(text: string): Promise<void> {
    const client = this.#client;
    if (!client) throw new Error("not connected");
    try {
      // Taken from the reply, as a busy channel's batch may leave it out.
      this.#receive((await client.rpc("chat:send", { channel: this.config.channel, text })).data);
      this.#showDue();
    } catch (error) {
      this.#set({ status: `not sent: ${(error as { message: string }).message}` });
      throw error;
    }
  }

  #set(change: Partial<ChatState>): void {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener();
  }

  /** Takes a message once, whether it came live or from history. */
  #receive(message: Message): void {
    if (this.#seen.has(message.id) || this.#deleted.has(message.id)) return;
    if (message.pending) {
      if (!this.#pending.has(message.id)) this.#show(message);
      this.#pending.add(message.id);
      return;
    }
    // Approved: it now waits for the picture like any other.
    if (this.#pending.delete(message.id)) this.#drop(message.id);
    this.#seen.add(message.id);
    this.#held.add(message, performance.now());
  }

  /** Removes a deleted or rejected message. */
  #remove(id: string): void {
    this.#deleted.add(id);
    this.#pending.delete(id);
    this.#drop(id);
  }

  #drop(id: string): void {
    if (this.#state.lines.some((line) => line.id === id)) {
      this.#set({ lines: this.#state.lines.filter((line) => line.id !== id) });
    }
  }

  /** Adds a message in server receive order. */
  #show(message: Message): void {
    const line: ChatLine = {
      id: message.id,
      user: message.user,
      text: message.text,
      receivedAtMs: message.received_at_ms,
      pending: Boolean(message.pending),
    };
    const lines = [...this.#state.lines];
    const later = lines.findIndex((other) => other.receivedAtMs > line.receivedAtMs);
    lines.splice(later === -1 ? lines.length : later, 0, line);
    this.#set({ lines });
  }

  #showDue(): void {
    for (const message of this.#held.release(this.frameTime(), performance.now())) {
      if (!this.#deleted.has(message.id)) this.#show(message);
    }
  }
}

/** A line as text: the local time, the sender and the message. */
export function lineText(line: ChatLine): string {
  const time = new Date(line.receivedAtMs).toLocaleTimeString();
  return `${time} ${line.user}: ${line.text}${line.pending ? " (waiting for review)" : ""}`;
}

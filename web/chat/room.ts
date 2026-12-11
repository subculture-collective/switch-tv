// A stream's chat channel, without any page: joining, history, holding each message until the
// picture reaches it, moderators' deletions and sending. The React chat panel and the watch
// page render its state. The messages and calls are described in deploy/chat/README.md, and
// holding them for the video in README.md.
import type { Centrifuge, Subscription } from "centrifuge";
import { guestSession, openSession } from "../src/chat-session.ts";
import type { ChatConfig } from "../src/config.ts";
import { type Action, type Held, QUEUE_POLL_MS, type UserHistory } from "../src/moderation.ts";
import { type Card, type CardTarget, lookupCard } from "./card.ts";
import { Hold } from "./hold.ts";
import type { Identity } from "./identity.ts";
import { type Reply, unquote } from "./replies.ts";

interface Message extends Identity {
  id: string;
  user_id: string;
  user: string;
  text: string;
  received_at_ms: number;
  /** Held for review; only the sender gets it so marked. */
  pending?: boolean;
  reply?: Reply;
}

/** A message on screen. */
export interface ChatLine extends Identity {
  id: string;
  /** The sender's account. */
  userId: string;
  user: string;
  text: string;
  /** The server's receive time, in Unix milliseconds; lines are in this order. */
  receivedAtMs: number;
  /** Where the line came in the order shown, for alternating backgrounds. */
  ordinal: number;
  /** The sender's own message, waiting for a moderator. */
  pending: boolean;
  /** The message this one answers. */
  reply?: Reply;
  /**
   * A moderator deleted it while it was on screen. Moderators keep its text, to see what was
   * deleted; for everyone else it is empty.
   */
  deleted?: boolean;
}

/** The room's rules as this viewer meets them. Deadlines are in local `Date.now()` time. */
export interface RoomRules {
  /** Slow mode's interval; 0 is off. */
  slowSeconds: number;
  /** Messages with links wait for a moderator. */
  holdLinks: boolean;
  /** Moderators skip slow mode. */
  moderator: boolean;
  banned: boolean;
  /** When this viewer's time-out ends; 0 is none. */
  timeoutUntil: number;
  /** When slow mode lets this viewer send again; 0 is now. */
  nextSendAt: number;
}

/** Why the last message was not sent. */
export interface SendError {
  /** The chat service's refusal code, as in deploy/chat/README.md; 0 when it gave none. */
  code: number;
  text: string;
}

export interface ChatState {
  status: string;
  lines: readonly ChatLine[];
  /** How many messages a busy channel's batches left out. */
  dropped: number;
  /** Signed in, so this viewer can send. */
  canSend: boolean;
  /** The signed-in account's name; null for a guest. */
  viewer: string | null;
  room: RoomRules;
  /** Why the last message was not sent; null after a message goes through. */
  sendError: SendError | null;
  /** Messages waiting for review, oldest first; null unless this viewer moderates. */
  held: readonly Held[] | null;
}

interface RoomReply {
  slow_seconds: number;
  hold_links: boolean;
  user_id: string;
  moderator: boolean;
  banned: boolean;
  timeout_ms: number;
  slow_wait_ms: number;
}

export const openRoom: RoomRules = {
  slowSeconds: 0,
  holdLinks: false,
  moderator: false,
  banned: false,
  timeoutUntil: 0,
  nextSendAt: 0,
};

export const initialChat: ChatState = {
  status: "connecting",
  lines: [],
  dropped: 0,
  canSend: false,
  viewer: null,
  room: openRoom,
  sendError: null,
  held: null,
};

interface ModeratorEvent {
  type: string;
  user_id?: string;
  until_ms?: number;
  at_ms?: number;
  slow_seconds?: number;
  hold_links?: boolean;
}

/**
 * What to tell a viewer whose message the chat service refused, by its code in
 * deploy/chat/README.md. The service's own words say how long to wait.
 */
export function describeRefusal(code: number, message: string): SendError {
  const sentence = message.charAt(0).toUpperCase() + message.slice(1);
  switch (code) {
    case 401:
      return { code, text: "Sign in to send messages." };
    case 422:
      return {
        code,
        text: "Not sent: your message contains a blocked word. Edit it and try again.",
      };
    case 423:
    case 429:
      return { code, text: `${sentence}.` };
    default:
      return { code, text: `Not sent: ${message}` };
  }
}

/** How many lines are kept; older ones are dropped. */
const MAX_LINES = 5000;

/** How often held messages are checked against the picture. */
const TICK_MS = 50;

/**
 * One viewer's place in a channel. `frameTime` gives the capture time of the video frame on
 * screen, in Unix milliseconds; each message waits for it to pass the message's server time.
 * While it gives undefined, messages show as they arrive.
 */
export class ChatRoom {
  #state: ChatState = initialChat;
  // This viewer's account, to tell which live time-outs and bans are theirs.
  #userId = "";
  readonly #listeners = new Set<() => void>();
  readonly #seen = new Set<string>();
  // Remembered, as a deletion can arrive before the history that still holds the message,
  // or while the message is held for the picture.
  readonly #deleted = new Set<string>();
  readonly #held = new Hold<Message>();
  // The sender's own messages that wait for a moderator, shown at once and marked.
  readonly #pending = new Set<string>();
  #ordinal = 0;
  #client: Centrifuge | undefined;
  #sub: Subscription | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  // Reads the review queue again, as viewers are not told a message was held.
  #heldTimer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  readonly config: ChatConfig;
  frameTime: () => number | undefined;
  // A guest never asks for a token, even where a login cookie exists (the overlay).
  readonly #guest: boolean;

  constructor(
    config: ChatConfig,
    frameTime: () => number | undefined = () => undefined,
    { guest = false } = {},
  ) {
    this.config = config;
    this.frameTime = frameTime;
    this.#guest = guest;
  }

  getState = (): ChatState => this.#state;

  /** Reads a user's card: their latest messages in this channel. */
  lookup = (target: CardTarget): Promise<Card> => {
    const client = this.#client;
    if (!client) return Promise.reject(new Error("not connected"));
    return lookupCard((method, data) => client.rpc(method, data), this.config.channel, target);
  };

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Joins the channel. A signed-in account sends; a guest only reads. */
  async start(): Promise<void> {
    const { gatewayUrl, channel } = this.config;
    const { client, name } = this.#guest ? guestSession(gatewayUrl) : await openSession(gatewayUrl);
    if (this.#stopped) return;
    this.#client = client;
    const sub = client.newSubscription(channel);
    this.#sub = sub;
    this.#set({ canSend: Boolean(name), viewer: name });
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
      if (data.type === "delete" || data.type === "reject")
        this.#remove(data.id, data.type === "delete");
      if (data.type !== "batch") {
        this.#moderated(data);
        if (data.type === "approve" || data.type === "reject" || data.type === "delete") {
          void this.#readHeld();
        }
        return;
      }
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
        this.#joinedRoom(data.room as RoomReply);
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
    clearInterval(this.#heldTimer);
    this.#sub?.removeAllListeners();
    this.#client?.removeAllListeners();
    this.#client?.disconnect();
  }

  /**
   * Sends a message, answering the one with the ID `replyTo` if given; on failure
   * `sendError` says why and the promise rejects.
   */
  async send(text: string, replyTo?: string): Promise<void> {
    const client = this.#client;
    if (!client) throw new Error("not connected");
    try {
      // Taken from the reply, as a busy channel's batch may leave it out.
      const message = { channel: this.config.channel, text, reply_to: replyTo };
      this.#receive((await client.rpc("chat:send", message)).data);
      this.#showDue();
      const { room } = this.#state;
      const nextSendAt =
        room.slowSeconds > 0 && !room.moderator ? Date.now() + room.slowSeconds * 1000 : 0;
      this.#set({ sendError: null, room: { ...room, nextSendAt } });
    } catch (error) {
      const refusal = error as { code?: number; message?: string };
      const sendError = describeRefusal(refusal.code ?? 0, refusal.message ?? String(error));
      const room =
        refusal.code === 423 && /banned/.test(refusal.message ?? "")
          ? { ...this.#state.room, banned: true }
          : this.#state.room;
      this.#set({ sendError, room });
      throw error;
    }
  }

  /**
   * Deletes a message, or times out, bans or unbans a user in this channel, for moderators; the
   * service refuses anyone else. On failure the status line says why and the promise rejects.
   */
  async moderate(
    method: "delete" | "timeout" | "ban" | "unban",
    args: { id?: string; user_id?: string; seconds?: number },
  ): Promise<void> {
    const client = this.#client;
    if (!client) throw new Error("not connected");
    try {
      await client.rpc(`chat:${method}`, { channel: this.config.channel, ...args });
    } catch (error) {
      this.#set({ status: `${method} failed: ${(error as { message: string }).message}` });
      throw error;
    }
  }

  /** The actions taken against a user, newest first, for moderators. */
  async userActions(userId: string): Promise<Action[]> {
    const client = this.#client;
    if (!client) throw new Error("not connected");
    const { data } = await client.rpc("chat:user", { user_id: userId });
    return (data as UserHistory).actions;
  }

  /** Approves or rejects a held message, for moderators. */
  async decide(id: string, decision: "approve" | "reject"): Promise<void> {
    const client = this.#client;
    if (!client) return;
    try {
      await client.rpc(`chat:${decision}`, { channel: this.config.channel, id });
    } catch (error) {
      this.#set({ status: `${decision} failed: ${(error as { message: string }).message}` });
    }
    await this.#readHeld();
  }

  /** Reads the review queue while this viewer moderates. */
  async #readHeld(): Promise<void> {
    const client = this.#client;
    if (!client || !this.#state.room.moderator) return;
    try {
      const { data } = await client.rpc("chat:pending", { channel: this.config.channel });
      if (!this.#stopped) this.#set({ held: data.messages as Held[] });
    } catch (error) {
      this.#set({ status: `review queue failed: ${(error as { message: string }).message}` });
    }
  }

  /** Takes the room's rules from a history reply. */
  #joinedRoom(reply: RoomReply): void {
    this.#userId = reply.user_id;
    const now = Date.now();
    this.#set({
      room: {
        slowSeconds: reply.slow_seconds,
        holdLinks: reply.hold_links,
        moderator: reply.moderator,
        banned: reply.banned,
        timeoutUntil: reply.timeout_ms > 0 ? now + reply.timeout_ms : 0,
        nextSendAt: reply.slow_wait_ms > 0 ? now + reply.slow_wait_ms : 0,
      },
    });
    clearInterval(this.#heldTimer);
    if (reply.moderator) {
      void this.#readHeld();
      this.#heldTimer = setInterval(() => void this.#readHeld(), QUEUE_POLL_MS);
    }
  }

  /** Applies a moderator's action that changes what this viewer can send. */
  #moderated(event: ModeratorEvent): void {
    const room = { ...this.#state.room };
    if (event.type === "slow") {
      room.slowSeconds = event.slow_seconds ?? 0;
      if (!room.slowSeconds) room.nextSendAt = 0;
    } else if (event.type === "links") {
      room.holdLinks = Boolean(event.hold_links);
    } else if (this.#userId && event.user_id === this.#userId) {
      if (event.type === "ban") room.banned = true;
      if (event.type === "unban") Object.assign(room, { banned: false, timeoutUntil: 0 });
      // The service's clock may differ from this one, so only the length counts.
      if (event.type === "timeout" && event.until_ms && event.at_ms) {
        room.timeoutUntil = Date.now() + (event.until_ms - event.at_ms);
      }
    } else {
      return;
    }
    this.#set({ room });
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

  /**
   * Removes a deleted or rejected message. A deleted one that is on screen, and was not just
   * held for review, stays as a placeholder, so that the log does not shift under the viewer.
   */
  #remove(id: string, placeholder = false): void {
    this.#deleted.add(id);
    this.#pending.delete(id);
    const line = this.#state.lines.find((other) => other.id === id);
    if (placeholder && line && !line.pending) {
      const { moderator } = this.#state.room;
      const gone: ChatLine = moderator
        ? { ...line, deleted: true }
        : { ...line, deleted: true, text: "", reply: undefined };
      this.#set({ lines: this.#state.lines.map((other) => (other === line ? gone : other)) });
    } else {
      this.#drop(id);
    }
    const lines = unquote(this.#state.lines, this.#deleted);
    if (lines !== this.#state.lines) this.#set({ lines });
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
      userId: message.user_id,
      user: message.user,
      text: message.text,
      color: message.color,
      badges: message.badges,
      receivedAtMs: message.received_at_ms,
      ordinal: this.#ordinal++,
      pending: Boolean(message.pending),
      reply: message.reply,
    };
    const lines = [...this.#state.lines];
    const later = lines.findIndex((other) => other.receivedAtMs > line.receivedAtMs);
    // The message it answers may have been deleted while this one was on its way.
    lines.splice(later === -1 ? lines.length : later, 0, ...unquote([line], this.#deleted));
    if (lines.length > MAX_LINES) lines.shift();
    this.#set({ lines });
  }

  #showDue(): void {
    for (const message of this.#held.release(this.frameTime(), performance.now())) {
      if (!this.#deleted.has(message.id)) this.#show(message);
    }
  }
}

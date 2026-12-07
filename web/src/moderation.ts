// What the moderator console shows and how it words it: the shapes of the chat gateway's
// moderator calls (deploy/chat/README.md#moderator-console), the one-line description of an
// action in the log, and the on-screen list of a channel's messages. The page is
// components/Moderate.tsx.

export interface Message {
  id: string;
  channel: string;
  user_id: string;
  user: string;
  text: string;
  received_at_ms: number;
}

export interface Held extends Message {
  reason: "link" | "classifier";
  score?: number;
}

export interface Action {
  type: "delete" | "timeout" | "ban" | "unban" | "slow" | "approve" | "reject" | "links";
  channel: string;
  id?: string;
  user_id?: string;
  user?: string;
  until_ms?: number;
  slow_seconds?: number;
  hold_links?: boolean;
  at_ms: number;
  moderator: string;
  seq: number;
}

export interface UserHistory {
  messages: Message[];
  actions: Action[];
}

/** How many of the channel's messages the console keeps on screen. */
export const MAX_SHOWN = 200;
/** How often the queue of held messages is read again. Viewers are not told a message was held. */
export const QUEUE_POLL_MS = 3000;

export const time = (ms: number) => new Date(ms).toLocaleTimeString();

/** One line for an action in the log: who did what, and when. */
export function describeAction(action: Action): string {
  const who = action.user || action.user_id;
  const what = {
    delete: `deleted a message from ${who || "someone"}`,
    timeout: `timed out ${who} until ${time(action.until_ms ?? 0)}`,
    ban: `banned ${who}`,
    unban: `unbanned ${who}`,
    slow: action.slow_seconds
      ? `set slow mode to ${action.slow_seconds} s`
      : "turned slow mode off",
    approve: `approved a message from ${who}`,
    reject: `rejected a message from ${who}`,
    links: action.hold_links ? "held messages with links" : "stopped holding messages with links",
  }[action.type];
  return `${time(action.at_ms)} ${action.moderator} ${what} in ${action.channel}`;
}

/**
 * The channel's messages with this one added, in server receive order. A message already shown
 * leaves the list as it is, and the oldest drop off past `MAX_SHOWN`.
 */
export function addMessage(shown: Message[], message: Message): Message[] {
  if (shown.some((other) => other.id === message.id)) return shown;
  const at = shown.findIndex((other) => other.received_at_ms > message.received_at_ms);
  const next = at < 0 ? [...shown, message] : [...shown.slice(0, at), message, ...shown.slice(at)];
  return next.length > MAX_SHOWN ? next.slice(next.length - MAX_SHOWN) : next;
}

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

/** The time-out lengths the chat column offers besides a custom one. */
export const TIMEOUT_PRESETS = [
  { seconds: 60, label: "1 minute" },
  { seconds: 600, label: "10 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 86400, label: "1 day" },
] as const;

export const TIMEOUT_UNITS = { minutes: 60, hours: 3600, days: 86400 } as const;
/** The longest time-out the chat service accepts: 14 days. */
export const MAX_TIMEOUT_SECONDS = 14 * 86400;

/** A custom time-out's length in seconds, or why it cannot be. */
export function customTimeout(
  amount: number,
  unit: keyof typeof TIMEOUT_UNITS,
): { seconds: number } | { error: string } {
  const seconds = amount * TIMEOUT_UNITS[unit];
  if (!Number.isInteger(amount) || seconds < 60 || seconds > MAX_TIMEOUT_SECONDS) {
    return { error: "Choose a whole length from 1 minute to 14 days." };
  }
  return { seconds };
}

/**
 * Whether a user is banned from a channel, and when a time-out there ends (0 if none or over),
 * from the actions against them, newest first: the latest time-out counts, and an unban ends
 * everything before it.
 */
export function restriction(
  actions: readonly Action[],
  channel: string,
  now: number,
): { banned: boolean; timeoutUntil: number } {
  let banned = false;
  let timeoutUntil = 0;
  let timedOut = false;
  for (const action of actions) {
    if (action.channel !== channel) continue;
    if (action.type === "unban") break;
    if (action.type === "ban") banned = true;
    if (action.type === "timeout" && !timedOut) {
      timedOut = true;
      if ((action.until_ms ?? 0) > now) timeoutUntil = action.until_ms ?? 0;
    }
  }
  return { banned, timeoutUntil };
}

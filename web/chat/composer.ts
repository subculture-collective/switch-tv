// What the send box says before a viewer sends: the character count, and whether a ban, a
// time-out or slow mode stops them, and for how long. No DOM, so it runs under `node --test`.
import type { RoomRules } from "./room.ts";

/** The chat service's limit, in characters (code points), as in deploy/chat/README.md. */
export const MAX_CHARS = 500;

/** Characters as the chat service counts them: code points, not UTF-16 units. */
export function countChars(text: string): number {
  return [...text].length;
}

export interface Block {
  /** What to show the viewer. */
  text: string;
  /** Milliseconds until it ends; undefined while it lasts until a moderator lifts it. */
  leftMs?: number;
}

/** Why this viewer cannot send at `now` (local `Date.now()` time), or null if they can. */
export function sendBlock(room: RoomRules, now: number): Block | null {
  if (room.banned) return { text: "You are banned from this channel." };
  if (room.timeoutUntil > now) {
    const leftMs = room.timeoutUntil - now;
    return { text: `You are timed out for another ${formatWait(leftMs)}.`, leftMs };
  }
  if (room.nextSendAt > now) {
    const leftMs = room.nextSendAt - now;
    return { text: `Slow mode: you can send again in ${formatWait(leftMs)}.`, leftMs };
  }
  return null;
}

/** The room's standing rules, for a line above the send box. */
export function roomRules(room: RoomRules): string[] {
  const rules: string[] = [];
  if (room.slowSeconds > 0) {
    rules.push(
      room.moderator
        ? `Slow mode is on (${formatWait(room.slowSeconds * 1000)}); moderators skip it.`
        : `Slow mode: one message every ${formatWait(room.slowSeconds * 1000)}.`,
    );
  }
  if (room.holdLinks) rules.push("Messages with links wait for a moderator.");
  return rules;
}

/** A wait rounded up to whole seconds: "45s", "4m 12s", "2h 5m", "3d 4h". */
export function formatWait(ms: number): string {
  let seconds = Math.max(1, Math.ceil(ms / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  seconds %= 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

// The user card: what a click on a name or mention in the log asks the chat service for
// (`chat:card`, deploy/chat/README.md), and how the answer is read. No DOM, so it runs under
// `node --test`.
import type { Badge, Identity } from "./identity.ts";

/** Who a card is opened for: all a row knows of them, or just the name a mention gives. */
export interface CardTarget {
  name: string;
  /** The account, when the row it came from has it. */
  userId?: string;
  color?: string;
  badges?: readonly Badge[];
}

export interface CardMessage extends Identity {
  id: string;
  text: string;
  /** The server's receive time, in Unix milliseconds. */
  received_at_ms: number;
}

export interface Card {
  /** The account, or empty when no recent message of the name was found. */
  user_id: string;
  /** Their latest messages in the channel, newest first. */
  messages: CardMessage[];
}

export type Rpc = (method: string, data: unknown) => Promise<{ data: Card }>;

export type Lookup = (target: CardTarget) => Promise<Card>;

/** Reads a card by account when the row had it, else by name. */
export async function lookupCard(rpc: Rpc, channel: string, target: CardTarget): Promise<Card> {
  const who = target.userId ? { user_id: target.userId } : { name: target.name };
  return (await rpc("chat:card", { channel, ...who })).data;
}

/** The card's heading: what the row it came from knew, or else what the service found. */
export function cardIdentity(
  target: CardTarget,
  card: Card | null,
): { userId: string; color: string | undefined; badges: readonly Badge[] } {
  const latest = card?.messages[0];
  return {
    userId: target.userId || card?.user_id || "",
    color: target.color ?? latest?.color,
    badges: target.badges ?? latest?.badges ?? [],
  };
}

// Holds chat messages until the picture catches up with them (section 4.8 of
// docs/architecture-plan.md). No DOM, so it runs under `node --test`.

/**
 * The longest a message is held, counted from its arrival. A viewer further behind
 * than this, or paused longer, sees messages this late and no later. See README.md.
 */
export const MAX_HOLD_MS = 15_000;

interface Timed {
  /** When the chat service received the message, in Unix milliseconds. */
  received_at_ms: number;
}

export class Hold<M extends Timed> {
  #waiting: { message: M; deadline: number }[] = [];

  /** Takes a message that arrived at `now`, a `performance.now()` reading. */
  add(message: M, now: number): void {
    this.#waiting.push({ message, deadline: now + MAX_HOLD_MS });
  }

  /**
   * Removes and returns the messages that are due, in no particular order.
   * `frameTime` is the capture time of the frame on screen, in Unix milliseconds;
   * undefined means sync is off, and every message is due.
   */
  release(frameTime: number | undefined, now: number): M[] {
    // A message that has waited long enough takes every older one with it, so none
    // appears later above a newer message.
    let upTo = frameTime ?? Number.POSITIVE_INFINITY;
    for (const { message, deadline } of this.#waiting) {
      if (now >= deadline) upTo = Math.max(upTo, message.received_at_ms);
    }
    const due: M[] = [];
    this.#waiting = this.#waiting.filter(({ message }) => {
      if (message.received_at_ms > upTo) return true;
      due.push(message);
      return false;
    });
    return due;
  }
}

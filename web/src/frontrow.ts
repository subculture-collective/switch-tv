// Front-row seats from the control plane (control/README.md#front-row).
import type { FrontRow, StageSeat } from "../player/index.ts";

/** What the control plane says about a stream's front row. */
export interface FrontRowState {
  /** Someone publishes in the stream's Stage room. */
  live: boolean;
  seats: number;
  free: number;
}

/** A taken seat, as the control plane hands it out. */
export interface SeatReply {
  url: string;
  token: string;
  seat: string;
  /** Seconds between renewals; the seat lapses after three missed ones. */
  renew_in: number;
}

/** A `frontRow` option for createPlayer: the seats of `broadcast` at `endpoint`. */
export function frontRowSeats(endpoint: string, broadcast: string): FrontRow {
  return {
    async available() {
      const response = await fetch(`${endpoint}?broadcast=${encodeURIComponent(broadcast)}`, {
        cache: "no-store",
      });
      if (!response.ok) return false;
      const state = (await response.json()) as FrontRowState;
      return state.live && state.free > 0;
    },

    async take(lost) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ broadcast }),
      });
      const reply = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(reply.error ?? `front row answered ${response.status}`);
      return holdSeat(`${endpoint}/${encodeURIComponent(reply.seat)}`, reply as SeatReply, lost);
    },
  };
}

/**
 * Renews the seat at `seatUrl` until it is released. A renewal the control plane refuses
 * means the seat lapsed, and `lost` is called; one that does not arrive is tried again next
 * time. Leaving the page gives the seat back.
 */
export function holdSeat(seatUrl: string, reply: SeatReply, lost: () => void): StageSeat {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    globalThis.removeEventListener?.("pagehide", release);
    fetch(seatUrl, { method: "DELETE", keepalive: true }).catch(() => {});
  };
  const timer = setInterval(async () => {
    const response = await fetch(seatUrl, { method: "POST" }).catch(() => undefined);
    if (response?.status === 404 && !released) {
      release();
      lost();
    }
  }, reply.renew_in * 1000);
  globalThis.addEventListener?.("pagehide", release);
  return { url: reply.url, token: reply.token, release };
}

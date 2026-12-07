// The player's state that the watch page shows, kept up to date from its events.
import { useEffect, useState } from "react";
import type { Latency, Player, Rung, Tier } from "../../../player/index.ts";

export interface PlayerStatus {
  tier: Tier | undefined;
  rung: Rung | undefined;
  rungs: Rung[];
  latency: Latency | undefined;
  paused: boolean;
  muted: boolean;
  volume: number;
  /** The last failure, cleared once a picture plays again. */
  problem: string;
  /** Whether the front row has a seat free. */
  frontRow: boolean;
}

export interface StatusActions {
  setProblem: (problem: string) => void;
  /** Hides the front-row offer until the player makes the next one. */
  withdrawFrontRow: () => void;
}

export function usePlayerStatus(player: Player | null): [PlayerStatus, StatusActions] {
  const [problem, setProblem] = useState("");
  const [frontRow, setFrontRow] = useState(false);
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!player) return;
    const update = () => redraw((n) => n + 1);
    const stops = [
      player.on("tier", ({ tier }) => {
        // Leaving the stage withdraws the offer until the next one.
        if (tier !== "stage") setFrontRow(false);
        update();
      }),
      player.on("rung", update),
      player.on("rungs", update),
      player.on("frontRow", ({ available }) => setFrontRow(available)),
      // A picture is playing again, so an earlier failure is over.
      player.on("latency", () => {
        setProblem("");
        update();
      }),
      player.on("error", (error) => setProblem(error.message)),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [player]);

  return [
    {
      tier: player?.tier,
      rung: player?.rung,
      rungs: player?.rungs ?? [],
      latency: player?.latency,
      paused: player?.paused ?? false,
      muted: player?.muted ?? true,
      volume: player?.volume ?? 1,
      problem,
      frontRow,
    },
    { setProblem, withdrawFrontRow: () => setFrontRow(false) },
  ];
}

/** The status line: tier, rung, how far behind live, and any problem. */
export function statusText({ tier, rung, latency, paused, problem }: PlayerStatus): string {
  if (!tier) return "connecting";
  const parts: string[] = [tier];
  if (rung?.height) parts.push(`${rung.height}p`);
  if (paused) parts.push("paused");
  else if (latency) parts.push(`${(latency.ms / 1000).toFixed(2)} s behind live`);
  if (problem) parts.push(problem);
  return parts.join(" · ");
}

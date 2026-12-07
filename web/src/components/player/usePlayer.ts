// A Player from web/player for the life of a component: made on mount, closed on unmount.
// React StrictMode mounts twice in development; the first player is closed before the second
// starts, so only one engine plays.
import { type RefObject, useEffect, useState } from "react";
import { createPlayer, type Player, type PlayerOptions, reportQoE } from "../../../player/index.ts";

export function usePlayer(
  container: RefObject<HTMLDivElement | null>,
  options: PlayerOptions,
  qoe?: { url: string; broadcast: string },
  enabled = true,
): Player | null {
  const [player, setPlayer] = useState<Player | null>(null);
  // Options are read once per broadcast; the page makes them from the URL.
  const { broadcast } = options;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new player only for a new broadcast
  useEffect(() => {
    if (!enabled) return;
    const element = container.current;
    if (!element) return;
    const made = createPlayer(element, options);
    // Before any other listener, so the reporter sees the start.
    const stopQoE = qoe ? reportQoE(made, qoe) : undefined;
    setPlayer(made);
    return () => {
      stopQoE?.();
      made.close();
      setPlayer(null);
    };
  }, [broadcast, enabled]);
  return player;
}

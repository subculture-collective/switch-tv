// The channels live now, from /api/directory, asked again every 10 s.
import { useEffect, useState } from "react";
import type { Channel } from "../Directory.tsx";

const refreshMs = 10_000;

/** Undefined until the first answer. */
export function useLiveChannels(): Channel[] | undefined {
  const [channels, setChannels] = useState<Channel[] | undefined>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    async function refresh(): Promise<void> {
      try {
        const response = await fetch("/api/directory", {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (response.ok) setChannels(((await response.json()) as { channels: Channel[] }).channels);
      } catch {
        if (controller.signal.aborted) return;
      }
      timer = setTimeout(refresh, refreshMs);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return channels;
}

/** The first letter of a channel's name, for its round badge. */
export function initial(name: string): string {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
}

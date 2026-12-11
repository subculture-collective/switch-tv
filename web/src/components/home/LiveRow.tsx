// The live channels, most watched first, asked again every 10 s. Mature streams are left out for a
// viewer who chose to hide them, as on the browse page. A signed-in viewer's row is the rest of the
// live channels, recommended: the followed ones have a row of their own.

import { useEffect, useState } from "react";
import { sortChannels } from "../../browse.ts";
import { getMature, listable } from "../../preferences.ts";
import { Card, type Channel } from "../Directory.tsx";
import { Row, type RowState } from "./Row.tsx";

const refreshMs = 10_000;
const shown = 8;

interface Props {
  /** The channels to recommend, out of the live ones; absent, the row lists them all. */
  recommend?: (channels: Channel[]) => Channel[];
}

export function LiveRow({ recommend }: Props) {
  const [state, setState] = useState<RowState<Channel>>({ kind: "loading" });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    async function refresh(): Promise<void> {
      try {
        const response = await fetch("/api/directory", {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) throw new Error(`${response.status}`);
        const { channels } = (await response.json()) as { channels: Channel[] };
        setState({ kind: "ready", items: listable(channels, getMature()) });
      } catch {
        if (controller.signal.aborted) return;
        // An old list could show a stream that has ended.
        setState({ kind: "failed" });
      }
      timer = setTimeout(refresh, refreshMs);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  const items = state.kind === "ready" ? (recommend?.(state.items) ?? state.items) : [];
  if (recommend && state.kind === "ready" && items.length === 0) return null;
  return (
    <Row
      id="home-live"
      title={recommend ? "Recommended" : "Live channels"}
      state={state.kind === "ready" ? { kind: "ready", items } : state}
      empty="No one is live right now."
      failed="Cannot load the live channels right now."
      more={<a href="/directory.html">Browse all</a>}
    >
      {(channels) =>
        sortChannels(channels, "viewers")
          .slice(0, shown)
          .map((channel) => <Card key={channel.broadcast} channel={channel} />)
      }
    </Row>
  );
}

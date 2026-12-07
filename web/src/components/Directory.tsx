// The channels that are live now, with their approximate viewer counts. It asks the control
// plane again every 2 s; see control/README.md.

import { useEffect, useState } from "react";

export interface Channel {
  name: string;
  broadcast: string;
  viewers: number;
}

const refreshMs = 2000;

interface Listing {
  channels: Channel[];
  status: string;
}

export function Directory() {
  const [listing, setListing] = useState<Listing>({ channels: [], status: "loading" });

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
        setListing({
          channels,
          status: channels.length ? `${channels.length} live now` : "no one is live right now",
        });
      } catch {
        if (controller.signal.aborted) return;
        // An old list could show a stream that has ended.
        setListing({ channels: [], status: "cannot load the directory; trying again" });
      }
      timer = setTimeout(refresh, refreshMs);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  return (
    <main>
      <h1>Live channels</h1>
      <p>
        <a href="/account.html">Sign in or sign up</a>
      </p>
      <p role="status">{listing.status}</p>
      <ul aria-label="Live channels">
        {listing.channels.map((channel) => (
          <ChannelRow key={channel.broadcast} channel={channel} />
        ))}
      </ul>
    </main>
  );
}

function ChannelRow({ channel: { name, broadcast, viewers } }: { channel: Channel }) {
  return (
    <li>
      <a href={`/?broadcast=${encodeURIComponent(broadcast)}`}>{name}</a>{" "}
      <span className="live">live</span>{" "}
      <span>
        {viewers} {viewers === 1 ? "viewer" : "viewers"}
      </span>
    </li>
  );
}

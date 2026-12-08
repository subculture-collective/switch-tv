// The channels that are live now, with their approximate viewer counts. It asks the control
// plane again every 2 s; see control/README.md.

import { useEffect, useState } from "react";
import { channelPage } from "../channel.ts";
import "../styles/directory.css";
import { Shell } from "./Shell.tsx";

export interface Channel {
  name: string;
  broadcast: string;
  viewers: number;
  /** What the streamer says about the stream; empty when they have not said. */
  title: string;
  category: string;
  tags: string[];
  /** An ISO 639 code, or empty. */
  language: string;
  mature: boolean;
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
    <Shell current="directory" sidebar>
      <h1>Live channels</h1>
      <p>
        <a href="/account.html">Sign in or sign up</a> to chat. Watching needs no account.
      </p>
      <p role="status" className="quiet">
        {listing.status}
      </p>
      <ul className="channels" aria-label="Live channels">
        {listing.channels.map((channel) => (
          <ChannelRow key={channel.broadcast} channel={channel} />
        ))}
      </ul>
    </Shell>
  );
}

function ChannelRow({ channel: { name, broadcast, viewers } }: { channel: Channel }) {
  return (
    <li>
      <a className="channel" href={channelPage(broadcast)}>
        {name}
      </a>{" "}
      <a href={`/?broadcast=${encodeURIComponent(broadcast)}`}>Watch</a>{" "}
      <span className="live">live</span>{" "}
      <span className="mono quiet">
        {viewers} {viewers === 1 ? "viewer" : "viewers"}
      </span>
    </li>
  );
}

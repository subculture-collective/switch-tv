// What the streamer says about their stream and channel, from the control plane, asked again
// every minute so a new title shows without a reload.
import { useEffect, useState } from "react";
import { type ChannelInfo, channelOfStream, infoPath } from "../../channel-info.ts";

const refreshMs = 60_000;

/** Undefined until known, and for a broadcast that is not a user's channel. */
export function useChannelInfo(stream: string): ChannelInfo | undefined {
  return useChannelInfoState(stream).info;
}

/** As `useChannelInfo`, and `settled` once the first answer, or failure, is in. */
export function useChannelInfoState(stream: string): {
  info: ChannelInfo | undefined;
  settled: boolean;
} {
  const [info, setInfo] = useState<ChannelInfo | undefined>();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    setInfo(undefined);
    const channel = channelOfStream(stream);
    setSettled(channel === undefined);
    if (!channel) return;
    const controller = new AbortController();
    const load = () => {
      fetch(infoPath(channel), {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      })
        .then((response) => (response.ok ? (response.json() as Promise<ChannelInfo>) : undefined))
        .then((found) => {
          if (found) setInfo(found);
        })
        .catch(() => undefined)
        .finally(() => setSettled(true));
    };
    load();
    const timer = setInterval(load, refreshMs);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [stream]);
  return { info, settled };
}

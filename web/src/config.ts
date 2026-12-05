export interface WatchConfig {
  relayUrl: string;
  broadcast: string;
}

/**
 * Reads what the watch page plays from the build environment, with the `make dev` defaults.
 * A `?broadcast=` in the page's query string picks another broadcast on the same relay.
 */
export function watchConfig(
  env: { VITE_RELAY_URL?: string; VITE_BROADCAST?: string },
  query = "",
): WatchConfig {
  return {
    relayUrl: env.VITE_RELAY_URL || "http://127.0.0.1:4480",
    broadcast: new URLSearchParams(query).get("broadcast") || env.VITE_BROADCAST || "test.hang",
  };
}

export interface ChatConfig {
  gatewayUrl: string;
  channel: string;
  name: string;
}

/** A throwaway chat identity for a viewer who gave none. */
export function guestName(): string {
  return `guest-${Math.floor(Math.random() * 10_000)}`;
}

/**
 * Reads where chat connects, with the `make chat` defaults. The chat channel belongs to a
 * stream: `?broadcast=` as on the watch page, without what follows a `/`, so the ladder
 * `live.hang/transcode.hang` chats with `live.hang`. `?name=` is a placeholder identity until
 * accounts exist; without it the page uses `guest`.
 */
export function chatConfig(
  env: { VITE_CHAT_URL?: string; VITE_BROADCAST?: string },
  query: string,
  guest: string,
): ChatConfig {
  const { broadcast } = watchConfig(env, query);
  return {
    gatewayUrl: env.VITE_CHAT_URL || "ws://127.0.0.1:4487/connection/websocket",
    channel: `chat:${broadcast.split("/")[0]}`,
    name: new URLSearchParams(query).get("name") || guest,
  };
}

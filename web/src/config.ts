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

/**
 * Reads where the chat page connects, with the `make chat` defaults. The chat channel belongs to
 * a broadcast: `?broadcast=` as on the watch page. `?name=` is a placeholder identity until
 * accounts exist; without it the page uses `guestName`.
 */
export function chatConfig(
  env: { VITE_CHAT_URL?: string; VITE_BROADCAST?: string },
  query: string,
  guestName: string,
): ChatConfig {
  const { broadcast } = watchConfig(env, query);
  return {
    gatewayUrl: env.VITE_CHAT_URL || "ws://127.0.0.1:4487/connection/websocket",
    channel: `chat:${broadcast}`,
    name: new URLSearchParams(query).get("name") || guestName,
  };
}

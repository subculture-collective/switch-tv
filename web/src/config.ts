export type WatchConfig =
  /** A relay that needs no token. */
  | { relayUrl: string; broadcast: string }
  /** The control plane's session endpoint, which hands out the relay URL and a token. */
  | { sessionUrl: string; broadcast: string };

/**
 * Reads what the watch page plays from the build environment, with the `make dev` defaults.
 * `VITE_SESSION_URL` makes the page fetch relay tokens there instead of using `VITE_RELAY_URL`.
 * A `?broadcast=` in the page's query string picks another broadcast on the same relay.
 */
export function watchConfig(
  env: { VITE_RELAY_URL?: string; VITE_SESSION_URL?: string; VITE_BROADCAST?: string },
  query = "",
): WatchConfig {
  const broadcast =
    new URLSearchParams(query).get("broadcast") || env.VITE_BROADCAST || "test.hang";
  if (env.VITE_SESSION_URL) return { sessionUrl: env.VITE_SESSION_URL, broadcast };
  return { relayUrl: env.VITE_RELAY_URL || "http://127.0.0.1:4480", broadcast };
}

export interface ChatConfig {
  gatewayUrl: string;
  channel: string;
}

/**
 * Reads where chat connects, with the `make chat` defaults. The chat channel belongs to a
 * stream: `?broadcast=` as on the watch page, without what follows a `/`, so the ladder
 * `live.hang/transcode.hang` chats with `live.hang`.
 */
export function chatConfig(
  env: { VITE_CHAT_URL?: string; VITE_BROADCAST?: string },
  query: string,
): ChatConfig {
  const { broadcast } = watchConfig(env, query);
  return {
    gatewayUrl: env.VITE_CHAT_URL || "ws://127.0.0.1:4487/connection/websocket",
    channel: `chat:${broadcast.split("/")[0]}`,
  };
}

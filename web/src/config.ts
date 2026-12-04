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

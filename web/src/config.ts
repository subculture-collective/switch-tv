export interface WatchConfig {
  relayUrl: string;
  broadcast: string;
}

/** Reads what the watch page plays from the build environment, with the `make dev` defaults. */
export function watchConfig(env: {
  VITE_RELAY_URL?: string;
  VITE_BROADCAST?: string;
}): WatchConfig {
  return {
    relayUrl: env.VITE_RELAY_URL || "http://127.0.0.1:4480",
    broadcast: env.VITE_BROADCAST || "test.hang",
  };
}

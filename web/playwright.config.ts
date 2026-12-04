import { defineConfig, devices } from "@playwright/test";
import { ports, relayUrl, streams, webUrl } from "./e2e/stack.ts";

// SIGTERM lets the scripts stop their children; the default SIGKILL would orphan them.
const gracefulShutdown = { signal: "SIGTERM", timeout: 10_000 } as const;
const ingestStreams = Object.values(streams);

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  use: { ...devices["Desktop Chrome"], baseURL: webUrl },
  webServer: [
    {
      command: "../scripts/dev.sh",
      env: { RELAY_PORT: String(ports.relay), WEB_PORT: String(ports.web) },
      url: webUrl,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: `../services/ingest/ingest.sh ${ingestStreams.map((s) => s.spec).join(" ")}`,
      env: { RELAY_URL: relayUrl, INGEST_CORS_ORIGIN: webUrl },
      // The last WHIP listener's HTTP port.
      port: streams.whip.whipPort,
      gracefulShutdown,
      stdout: "pipe",
    },
  ],
});

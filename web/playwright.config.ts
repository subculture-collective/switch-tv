import { defineConfig, devices } from "@playwright/test";

// The e2e run starts its own stack, on other ports than `make dev` so both can run.
const relayPort = process.env.E2E_RELAY_PORT ?? "4490";
const webPort = process.env.E2E_WEB_PORT ?? "5190";
const baseURL = `http://127.0.0.1:${webPort}`;

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  use: { ...devices["Desktop Chrome"], baseURL },
  webServer: {
    command: "../scripts/dev.sh",
    env: { RELAY_PORT: relayPort, WEB_PORT: webPort },
    url: baseURL,
    // SIGTERM lets dev.sh stop its children; the default SIGKILL would orphan them.
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    stdout: "pipe",
  },
});

import { defineConfig, devices } from "@playwright/test";
import { chat, control, ports, relayUrl, streams, webUrl } from "./e2e/stack.ts";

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
      env: {
        RELAY_PORT: String(ports.relay),
        WEB_PORT: String(ports.web),
        VITE_CHAT_URL: chat.gatewayUrl,
        CONTROL_URL: control.apiUrl,
      },
      url: webUrl,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: `../services/ingest/ingest.sh ${ingestStreams.map((s) => s.spec).join(" ")}`,
      env: { RELAY_URL: relayUrl, INGEST_CORS_ORIGIN: webUrl },
      // The last WHIP listener's HTTP port.
      port: streams.clock.whipPort,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: "../deploy/chat/dev.sh",
      env: {
        CHAT_NATS_PORT: String(chat.ports.nats),
        CHAT_GATEWAY_PORT: String(chat.ports.gateway),
        CHAT_SERVICE_PORT: String(chat.ports.service),
        WEB_PORT: String(ports.web),
      },
      url: chat.healthUrl,
      // The first run compiles the chat service.
      timeout: 120_000,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: "../deploy/control/dev.sh",
      env: {
        CONTROL_PORT: String(control.ports.api),
        CONTROL_DB_PORT: String(control.ports.db),
        // A temporary database for each run.
        CONTROL_DB_DIR: "",
        CONTROL_MAIL_DIR: control.mailDir,
        WEB_PORT: String(ports.web),
      },
      url: control.healthUrl,
      // The first run compiles controld and downloads Postgres.
      timeout: 180_000,
      gracefulShutdown,
      stdout: "pipe",
    },
  ],
});

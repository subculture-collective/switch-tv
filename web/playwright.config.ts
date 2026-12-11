import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import {
  chat,
  control,
  ensureRelayKey,
  frontRowSeats,
  keyed,
  listed,
  mixed,
  ports,
  recordings,
  relayAuth,
  relayToken,
  relayUrl,
  stage,
  streams,
  webUrl,
} from "./e2e/stack.ts";

ensureRelayKey();

// SIGTERM lets the scripts stop their children; the default SIGKILL would orphan them.
// Chromium's fake camera and microphone, for the Stage guests.
const fakeMedia = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"];
const gracefulShutdown = { signal: "SIGTERM", timeout: 10_000 } as const;
const ingestStreams = [...Object.values(streams), mixed];

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  use: { ...devices["Desktop Chrome"], baseURL: webUrl },
  projects: [
    {
      name: "main",
      testIgnore: [
        "hls.spec.ts",
        "fallback.spec.ts",
        "wallclock.spec.ts",
        "stage.spec.ts",
        "frontrow.spec.ts",
        "mix.spec.ts",
        "vod.spec.ts",
        "clip.spec.ts",
      ],
    },
    // Every copy publishes to the one clock stream, so `--repeat-each` must not run two at once.
    { name: "wallclock", testMatch: "wallclock.spec.ts", workers: 1 },
    // They encode streams of their own, and beside them the tests that read a clock
    // burned into the picture drift past their limits. So they run after them.
    {
      name: "llhls",
      testMatch: ["hls.spec.ts", "fallback.spec.ts"],
      dependencies: ["main", "wallclock"],
    },
    // Three browsers encoding 720p video each, and a latency limit, so it runs last, with
    // the front row. Chromium's fake devices stand in for a camera and a microphone.
    {
      name: "stage",
      testMatch: ["stage.spec.ts", "frontrow.spec.ts"],
      dependencies: ["llhls"],
      use: { launchOptions: { args: fakeMedia } },
    },
    // Two guests, the compositor's browser and two viewers, after the stage test.
    {
      name: "mix",
      testMatch: "mix.spec.ts",
      dependencies: ["stage"],
      use: { launchOptions: { args: fakeMedia } },
    },
    // It encodes and records a stream of its own, so it runs on its own, last.
    { name: "vod", testMatch: "vod.spec.ts", dependencies: ["mix"] },
    // The same for clips, after it.
    { name: "clip", testMatch: "clip.spec.ts", dependencies: ["vod"] },
  ],
  webServer: [
    {
      command: "../scripts/dev.sh",
      env: {
        RELAY_PORT: String(ports.relay),
        RELAY_SIGNING_KEY: relayAuth.signingKey,
        RELAY_AUTH_PORT: String(relayAuth.port),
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
      // These streams test media, not keys; streamkey.spec.ts tests keys.
      env: {
        RELAY_URL: relayUrl,
        RELAY_SIGNING_KEY: relayAuth.signingKey,
        INGEST_CORS_ORIGIN: webUrl,
        INGEST_AUTH: "off",
      },
      // ingest.sh opens the public ports last.
      port: streams.clock.whipPort,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: `../services/ingest/ingest.sh ${keyed.spec} ${listed.spec}`,
      env: {
        RELAY_URL: relayUrl,
        RELAY_SIGNING_KEY: relayAuth.signingKey,
        INGEST_CORS_ORIGIN: webUrl,
        INGEST_AUTH_URL: control.internalUrl,
      },
      port: listed.whipPort,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: "../deploy/chat/dev.sh",
      env: {
        CHAT_NATS_PORT: String(chat.ports.nats),
        CHAT_GATEWAY_PORT: String(chat.ports.gateway),
        CHAT_SERVICE_PORT: String(chat.ports.service),
        // wallclock.spec.ts sends 20 messages from one account in under 3 s.
        CHAT_USER_BURST: "20",
        // chat.spec.ts checks that a blocked term is refused.
        CHAT_BLOCKLIST: path.resolve(import.meta.dirname, "e2e/blocklist.txt"),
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
        CONTROL_INTERNAL_PORT: String(control.ports.internal),
        // A temporary database for each run.
        CONTROL_DB_DIR: "",
        CONTROL_MAIL_DIR: control.mailDir,
        WEB_PORT: String(ports.web),
        // The directory lists every live broadcast, so its token covers them all.
        DIRECTORY_RELAY_URL: `${relayUrl}/?jwt=${relayToken({ subscribe: [""] })}`,
        // Short, so directory.spec.ts sees viewers come and go; 30 s outside tests.
        VIEWER_HEARTBEAT: "1s",
        // Each test account comes from its own address (e2e/accounts.ts).
        TRUST_PROXY: "true",
        RELAY_SIGNING_KEY: relayAuth.signingKey,
        RELAY_URL: relayUrl,
        RELAY_TOKEN_TTL: `${relayAuth.viewerTtlSeconds}s`,
        // The API key and secret are deploy/stage/dev.sh's defaults.
        LIVEKIT_URL: stage.url,
        STAGE_FRONT_ROW_SEATS: String(frontRowSeats),
        // Past broadcasts and clips, from the store vod.spec.ts and clip.spec.ts record to.
        ...recordings.env,
        // Channel emotes (emotes.spec.ts), in the same store under emotes/.
        EMOTE_S3_ENDPOINT: recordings.env.RECORD_S3_ENDPOINT,
        EMOTE_S3_BUCKET: recordings.env.RECORD_S3_BUCKET,
        EMOTE_S3_REGION: recordings.env.RECORD_S3_REGION,
        EMOTE_S3_ACCESS_KEY_ID: recordings.env.AWS_ACCESS_KEY_ID,
        EMOTE_S3_SECRET_ACCESS_KEY: recordings.env.AWS_SECRET_ACCESS_KEY,
      },
      url: control.healthUrl,
      // The first run compiles controld and downloads Postgres.
      timeout: 180_000,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: "../scripts/garage-dev.sh",
      env: {
        GARAGE_S3_PORT: String(recordings.port),
        GARAGE_REGION: recordings.env.RECORD_S3_REGION,
        GARAGE_DEFAULT_BUCKET: recordings.env.RECORD_S3_BUCKET,
        GARAGE_DEFAULT_ACCESS_KEY: recordings.env.AWS_ACCESS_KEY_ID,
        GARAGE_DEFAULT_SECRET_KEY: recordings.env.AWS_SECRET_ACCESS_KEY,
      },
      port: recordings.port,
      gracefulShutdown,
      stdout: "pipe",
    },
    {
      command: "../deploy/stage/dev.sh",
      env: { STAGE_PORT: String(stage.port) },
      url: stage.healthUrl,
      gracefulShutdown,
      stdout: "pipe",
    },
  ],
});

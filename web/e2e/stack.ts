// The e2e run starts its own stack, on other ports than `make dev` so both can run.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";

const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

const relayPort = port("E2E_RELAY_PORT", 4490);
const webPort = port("E2E_WEB_PORT", 5190);
// Eight ports from here up: an SRT and a WHIP port for each of four ingest streams.
const ingestPort = port("E2E_INGEST_PORT", 4491);
// Three ports from here up: nats-server, the chat gateway and the chat service.
const chatPort = port("E2E_CHAT_PORT", 4499);
// Eight ports from here up: controld, its Postgres, controld's internal API, the SRT
// and WHIP ports of two streams that need keys, and the relay's auth server.
const controlPort = port("E2E_CONTROL_PORT", 4502);
// Seven ports from here up: the packager's origin and MediaMTX's HLS and SRT (UDP) for
// hls.spec.ts, the same for fallback.spec.ts, and fallback.spec.ts's relay proxy (UDP and TCP).
const hlsPort = port("E2E_HLS_PORT", controlPort + 8);
// The RTMP port of the stream streamkey.spec.ts uses, above the packagers' ports.
const rtmpPort = port("E2E_RTMP_PORT", controlPort + 15);
// Two ports from here up: LiveKit's signalling (TCP) and its WebRTC media (UDP), for stage.spec.ts.
const stagePort = port("E2E_STAGE_PORT", controlPort + 16);
// Three ports from here up, for mix.spec.ts: the SRT and WHIP ports of the stream it mixes a
// Stage room into, and that stream's mix port (TCP and UDP).
const mixPort = port("E2E_MIX_PORT", controlPort + 18);
// Two ports from here up: Garage's S3 API and its RPC, the store vod.spec.ts records to.
const recordPort = port("E2E_RECORD_S3_PORT", controlPort + 21);

export const relayUrl = `http://127.0.0.1:${relayPort}`;
export const webUrl = `http://127.0.0.1:${webPort}`;
export const ports = { relay: relayPort, web: webPort };
export const chat = {
  ports: { nats: chatPort, gateway: chatPort + 1, service: chatPort + 2 },
  gatewayUrl: `ws://127.0.0.1:${chatPort + 1}/connection/websocket`,
  healthUrl: `http://127.0.0.1:${chatPort + 1}/health`,
};

// Browsers refuse passkeys on an IP address, and the session cookie belongs to one host, so the
// account page and a signed-in chat page are opened on localhost.
const signedInUrl = `http://localhost:${webPort}`;

export const control = {
  ports: { api: controlPort, db: controlPort + 1, internal: controlPort + 2 },
  apiUrl: `http://127.0.0.1:${controlPort}`,
  internalUrl: `http://127.0.0.1:${controlPort + 2}`,
  databaseUrl: `postgres://postgres:postgres@127.0.0.1:${controlPort + 1}/postgres?sslmode=disable`,
  // deploy/control/dev.sh builds it; `set-role` changes an account's role.
  bin: path.resolve(import.meta.dirname, `../../.tools/bin/controld-${controlPort}`),
  healthUrl: `http://127.0.0.1:${controlPort}/healthz`,
  // Where controld writes the emails it would send.
  mailDir: path.resolve(import.meta.dirname, `../../.tools/control/e2e-mail-${controlPort}`),
  webUrl: signedInUrl,
  accountUrl: `${signedInUrl}/account.html`,
};

// The local LiveKit server that hosts Stage rooms (deploy/stage/dev.sh).
export const stage = {
  port: stagePort,
  url: `ws://127.0.0.1:${stagePort}`,
  healthUrl: `http://127.0.0.1:${stagePort}/`,
};

// A throwaway Garage (scripts/garage-dev.sh) that controld reads recordings from. The key is
// fixed so that every process of the run agrees on it; the store lives on loopback for one run.
export const recordings = {
  port: recordPort,
  env: {
    RECORD_S3_ENDPOINT: `http://127.0.0.1:${recordPort}`,
    RECORD_S3_BUCKET: "recordings",
    RECORD_S3_REGION: "garage",
    AWS_ACCESS_KEY_ID: "GK0123456789abcdef01234567",
    AWS_SECRET_ACCESS_KEY: "e2e0".repeat(16),
  },
};

// Front-row seats per stream; frontrow.spec.ts fills them.
export const frontRowSeats = 2;

/** A stream packaged as LL-HLS by its own packager, which listens from `firstPort` up. */
function packaged(stream: string, firstPort: number) {
  return {
    stream,
    url: `http://127.0.0.1:${firstPort}/${stream}/index.m3u8`,
    env: {
      HLS_LISTEN: `127.0.0.1:${firstPort}`,
      MEDIAMTX_HLS_PORT: String(firstPort + 1),
      MEDIAMTX_SRT_PORT: String(firstPort + 2),
    },
  };
}

// A stream the HLS test publishes, transcodes and packages itself.
export const hls = packaged("hls.hang", hlsPort);
// The one the fallback tests publish and package, without a ladder.
export const fallback = { ...packaged("fallback.hang", hlsPort + 3), proxyPort: hlsPort + 6 };

function stream(name: string, index: number) {
  const srtPort = ingestPort + 2 * index;
  const whipPort = srtPort + 1;
  return {
    name,
    spec: `${name}:${srtPort}:${whipPort}`,
    srtUrl: `srt://127.0.0.1:${srtPort}?mode=caller&latency=120000&streamid=${name}`,
    whipUrl: `http://127.0.0.1:${whipPort}/${name}`,
    whipPort,
  };
}

export const streams = {
  srt: stream("srt.hang", 0),
  srtOther: stream("srt-other.hang", 1),
  whip: stream("whip.hang", 2),
  clock: stream("clock.hang", 3),
};

// The stream mix.spec.ts mixes a Stage room into: the streamer's own feed comes over SRT,
// and services/mixer sends the mix to its mix port.
export const mixed = {
  name: "mixed.hang",
  spec: `mixed.hang:${mixPort}:${mixPort + 1}::${mixPort + 2}`,
  srtUrl: `srt://127.0.0.1:${mixPort}?mode=caller&latency=120000&streamid=mixed.hang`,
  mixPort: mixPort + 2,
};

// The other streams are served without keys. These check them against the control plane, and
// each belongs to the user of the same name: streamkey.spec.ts uses one, directory.spec.ts
// the other.
function keyedStream(owner: string, index: number) {
  const srtPort = controlPort + 3 + 2 * index;
  const whipPort = srtPort + 1;
  const name = `${owner}.hang`;
  return {
    owner,
    name,
    spec: `${name}:${srtPort}:${whipPort}`,
    srtUrl: (key: string) =>
      `srt://127.0.0.1:${srtPort}?mode=caller&latency=120000${key ? `&streamid=${key}` : ""}`,
    whipUrl: `http://127.0.0.1:${whipPort}/${name}`,
    whipPort,
  };
}

// The first also takes RTMP.
const keyedBase = keyedStream("keyed_e2e", 0);
export const keyed = {
  ...keyedBase,
  spec: `${keyedBase.spec}:${rtmpPort}`,
  rtmpUrl: (key: string) => `rtmp://127.0.0.1:${rtmpPort}/live/${key}`,
};
export const listed = keyedStream("listed_e2e", 1);

export const moq = process.env.MOQ_BIN ?? path.resolve(import.meta.dirname, "../../.tools/bin/moq");
/** The environment for the moq CLI, which refuses to start with an unknown MOQ_* variable. */
export const moqEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("MOQ_")),
);

// The relay refuses anonymous sessions, as the managed one does (deploy/relay). Publishers
// get tokens signed with this key, and viewers get theirs from controld's session endpoint.
const relayKeyDir = path.resolve(import.meta.dirname, `../../.tools/e2e/relay-${relayPort}`);
export const relayAuth = {
  port: controlPort + 7,
  signingKey: path.join(relayKeyDir, "signing.jwk"),
  // Short, so the tests see the player renew tokens.
  viewerTtlSeconds: 15,
};

/** Makes the relay's signing key once; playwright.config.ts calls it before the stack starts. */
export function ensureRelayKey(): void {
  if (existsSync(relayAuth.signingKey)) return;
  mkdirSync(relayKeyDir, { recursive: true });
  const partial = `${relayAuth.signingKey}.${process.pid}`;
  execFileSync(moq, ["auth", "generate", "--algorithm", "EdDSA", "--out", partial], {
    env: moqEnv,
  });
  renameSync(partial, relayAuth.signingKey);
}

/**
 * Signs a relay token for `publish` and `subscribe` broadcasts. It lasts `ttl`, or until
 * `expires` (Unix seconds).
 */
export function relayToken({
  publish = [],
  subscribe = [],
  ttl = "1h",
  expires,
}: {
  publish?: string[];
  subscribe?: string[];
  ttl?: string;
  expires?: number;
}): string {
  const args = ["auth", "sign", "--key", relayAuth.signingKey];
  args.push(...(expires === undefined ? ["--ttl", ttl] : ["--expires", String(expires)]));
  for (const p of publish) args.push("--publish", p);
  for (const s of subscribe) args.push("--subscribe", s);
  return execFileSync(moq, args, { env: moqEnv, encoding: "utf8" }).trim();
}

/** The relay URL with a token that may subscribe to `broadcast`. */
export function subscribeUrl(broadcast: string): string {
  return `${relayUrl}/?jwt=${relayToken({ subscribe: [broadcast] })}`;
}

/** The relay URL with a token that may publish `broadcast`. */
export function publishUrl(broadcast: string): string {
  return `${relayUrl}/?jwt=${relayToken({ publish: [broadcast] })}`;
}

// The e2e run starts its own stack, on other ports than `make dev` so both can run.
import path from "node:path";

const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

const relayPort = port("E2E_RELAY_PORT", 4490);
const webPort = port("E2E_WEB_PORT", 5190);
// Eight ports from here up: an SRT and a WHIP port for each of four ingest streams.
const ingestPort = port("E2E_INGEST_PORT", 4491);
// Three ports from here up: nats-server, the chat gateway and the chat service.
const chatPort = port("E2E_CHAT_PORT", 4499);
// Seven ports from here up: controld, its Postgres, controld's internal API, and the
// SRT and WHIP ports of two streams that need keys.
const controlPort = port("E2E_CONTROL_PORT", 4502);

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

export const keyed = keyedStream("keyed_e2e", 0);
export const listed = keyedStream("listed_e2e", 1);

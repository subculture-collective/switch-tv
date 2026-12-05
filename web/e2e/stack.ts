// The e2e run starts its own stack, on other ports than `make dev` so both can run.
const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

const relayPort = port("E2E_RELAY_PORT", 4490);
const webPort = port("E2E_WEB_PORT", 5190);
// Eight ports from here up: an SRT and a WHIP port for each of four ingest streams.
const ingestPort = port("E2E_INGEST_PORT", 4491);
// Three ports from here up: nats-server, the chat gateway and the chat service.
const chatPort = port("E2E_CHAT_PORT", 4499);

export const relayUrl = `http://127.0.0.1:${relayPort}`;
export const webUrl = `http://127.0.0.1:${webPort}`;
export const ports = { relay: relayPort, web: webPort };
export const chat = {
  ports: { nats: chatPort, gateway: chatPort + 1, service: chatPort + 2 },
  gatewayUrl: `ws://127.0.0.1:${chatPort + 1}/connection/websocket`,
  healthUrl: `http://127.0.0.1:${chatPort + 1}/health`,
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

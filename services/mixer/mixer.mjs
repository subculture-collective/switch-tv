// The Stage mixer (#66): keeps one headless Chromium per stream on the compositor
// page (web/compositor.html), which joins the streamer's LiveKit room unseen and,
// while a guest is on camera, sends the mix over WHIP to the stream's mix listener
// (services/ingest). This process makes the WHIP requests for the page, so it
// always holds the session's URL: when the page goes off air, crashes or stops,
// it ends the session with DELETE and the streamer's own feed returns at once,
// rather than when ICE times out 20 s later. It restarts a page that fails.
//
// Usage: node services/mixer/mixer.mjs <name>.hang:<mix-port>[:<room>] ...
// The room defaults to <name>, as controld names a streamer's room.
//
// Environment (all optional):
//   MIXER_CONTROL_URL  controld's internal API, which issues the compositor's
//                      join token                default http://127.0.0.1:4485
//   MIXER_PAGE_URL     the compositor page        default http://127.0.0.1:5180/compositor.html
//   MIXER_CLOCK        1 draws the wall clock along the bottom of the mix, for
//                      the latency test; never in production
// See README.md here.
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** How long after a failure a stream's page starts again. */
const RESTART_MS = 2000;
/** How often the page's state is read. */
const POLL_MS = 1000;

/** Parses `<name>.hang:<mix-port>[:<room>]` into a stream to mix. */
export function parseStream(spec) {
  const m = /^(([a-z0-9_]{3,25})\.hang):([0-9]{1,5})(?::([a-z0-9_]{3,25}))?$/.exec(spec);
  if (!m || Number(m[3]) < 1 || Number(m[3]) > 65535) {
    throw new Error(`mixer: want <name>.hang:<mix-port>[:<room>], got '${spec}'`);
  }
  return {
    broadcast: m[1],
    room: m[4] ?? m[2],
    whipUrl: `http://127.0.0.1:${m[3]}/${m[1]}`,
  };
}

/** The page's URL: the LiveKit server and token go in the hash, which is never sent to a server. */
export function pageUrl(page, join, clock) {
  const hash = new URLSearchParams({ url: join.url, token: join.token });
  if (clock) hash.set("clock", "1");
  return `${page}#${hash}`;
}

const log = (stream, message) => console.log(`mixer: ${stream.broadcast} ${message}`);

/** A compositor join token for the stream's room, from controld. */
async function compositorToken(controlUrl, room) {
  const response = await fetch(`${controlUrl}/internal/stage/compositor`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room }),
  });
  if (!response.ok)
    throw new Error(`compositor token: ${response.status} ${await response.text()}`);
  return response.json();
}

/** The WHIP session of one stream's mix: at most one at a time. */
export class Whip {
  #url;
  #session;
  #onChange;

  constructor(url, onChange = () => {}) {
    this.#url = url;
    this.#onChange = onChange;
  }

  /** Posts an offer, ending any session before it, and returns the answer. */
  async offer(sdp) {
    await this.end();
    const response = await fetch(this.#url, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: sdp,
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`WHIP ${response.status}: ${body}`);
    const location = response.headers.get("location");
    if (!location) throw new Error("WHIP answer without a Location");
    this.#session = new URL(location, this.#url).href;
    this.#onChange(true);
    return body;
  }

  /** Ends the session, if there is one. The listener retracts the mix and the feed returns. */
  async end() {
    const session = this.#session;
    if (!session) return;
    this.#session = undefined;
    try {
      const response = await fetch(session, { method: "DELETE" });
      if (!response.ok && response.status !== 404) {
        throw new Error(`DELETE ${response.status}`);
      }
    } finally {
      this.#onChange(false);
    }
  }
}

/** Runs one page for `stream` until it fails or `stop` aborts. */
async function runPage(chromium, stream, config, stop) {
  const join = await compositorToken(config.controlUrl, stream.room);
  const whip = new Whip(stream.whipUrl, (on) => log(stream, on ? "on air" : "off air"));
  const browser = await chromium.launch({
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.exposeFunction("mixOffer", (sdp) => whip.offer(sdp));
    await page.exposeFunction("mixEnd", () => whip.end());
    page.on("console", (message) => {
      if (message.type() === "error") log(stream, `page: ${message.text()}`);
    });
    const ended = new Promise((resolve) => {
      browser.on("disconnected", () => resolve("the browser closed"));
      page.on("crash", () => resolve("the page crashed"));
      stop.addEventListener("abort", () => resolve("stopping"));
    });
    await page.goto(pageUrl(config.pageUrl, join, config.clock));
    log(stream, `joining room ${stream.room}`);
    let joined = false;
    let seen = 0;
    let stats = "";
    const watched = (async () => {
      for (;;) {
        await sleep(POLL_MS);
        const state = await page.evaluate(() => window.mix);
        for (const error of state.errors.slice(seen)) log(stream, `page: ${error}`);
        seen = state.errors.length;
        // Resolution and frame rate, when the sizes or the limit change.
        const shape = state.stats.replace(/ \d+ fps/g, "");
        if (state.stats && shape !== stats) log(stream, state.stats);
        stats = shape;
        if (state.failed) return "the mix's WHIP session failed";
        if (state.joined) joined = true;
        else if (joined) return "the page left the room";
        else if (state.errors.length) return "the page could not join";
      }
    })();
    return await Promise.race([ended, watched]);
  } finally {
    await whip.end().catch((error) => log(stream, `ending the WHIP session: ${error.message}`));
    await browser.close().catch(() => {});
  }
}

async function supervise(chromium, stream, config, stop) {
  while (!stop.aborted) {
    try {
      const why = await runPage(chromium, stream, config, stop);
      if (!stop.aborted) log(stream, `restarting: ${why}`);
    } catch (error) {
      if (!stop.aborted) log(stream, `restarting: ${error.message}`);
    }
    await sleep(RESTART_MS, undefined, { signal: stop }).catch(() => {});
  }
}

async function main(specs) {
  if (!specs.length) throw new Error("usage: mixer.mjs <name>.hang:<mix-port>[:<room>] ...");
  const streams = specs.map(parseStream);
  const config = {
    controlUrl: process.env.MIXER_CONTROL_URL || "http://127.0.0.1:4485",
    pageUrl: process.env.MIXER_PAGE_URL || "http://127.0.0.1:5180/compositor.html",
    clock: process.env.MIXER_CLOCK === "1",
  };
  const web = new URL("../../web/", import.meta.url);
  const { chromium } = createRequire(new URL("package.json", web))("@playwright/test");
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => stop.abort());
  }
  for (const stream of streams) log(stream, `mixes room ${stream.room} into ${stream.whipUrl}`);
  await Promise.all(streams.map((stream) => supervise(chromium, stream, config, stop.signal)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

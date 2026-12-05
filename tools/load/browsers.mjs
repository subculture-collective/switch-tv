// The load test's real viewers: a few headless Chromium pages that play a stream,
// one with the MoQ player and one with hls.js in low-latency mode, and read the
// clock burned into each picture they paint.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const web = new URL("../../web/", import.meta.url);

/**
 * Opens a page for each of `views` ({ tier: "moq" | "hls", url, broadcast }) and
 * watches until `until`. Returns, in the same order, what meter.mjs's
 * browserViewer takes.
 */
export async function watchInBrowsers(webUrl, views, { from, until }) {
  if (views.length === 0) return [];
  const { chromium } = createRequire(new URL("package.json", web))("@playwright/test");
  const hlsJs = fileURLToPath(new URL("node_modules/hls.js/dist/hls.min.js", web));
  // load.mjs handles signals: Playwright's own handlers would exit before it had
  // stopped the rest of the stack. The browser is still closed on exit.
  const browser = await chromium.launch({
    handleSIGHUP: false,
    handleSIGINT: false,
    handleSIGTERM: false,
  });
  try {
    return await Promise.all(
      views.map(async (view) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();
        const crashes = [];
        page.on("pageerror", (error) => crashes.push(error.message));
        const openedAt = Date.now();
        try {
          // A blank page of the web app, whose server provides the player and the barcode reader.
          await page.goto(`${webUrl}/e2e/blank.html`);
          if (view.tier === "hls") await page.addScriptTag({ path: hlsJs });
          const seen = await page.evaluate(play, { ...view, from, until });
          return { openedAt, ...seen, errors: [...seen.errors, ...crashes] };
        } catch (error) {
          return { openedAt, shown: [], errors: [error.message.split("\n")[0], ...crashes] };
        }
      }),
    );
  } finally {
    await browser.close();
  }
}

/** Runs in the page. */
async function play({ tier, url, broadcast, from, until }) {
  // Not literals, so Node does not try to resolve them.
  const modules = { burned: "/e2e/burned.ts", player: "/player/index.ts" };
  const { burnedClock, sinceBurned } = await import(modules.burned);
  const errors = [];
  const shown = [];
  let firstAt;
  let last;
  const see = (burned, at) => {
    if (burned === undefined || burned === last) return;
    last = burned;
    firstAt ??= at;
    if (at >= from && at <= until) shown.push([at, sinceBurned(at, burned)]);
  };
  const container = document.getElementById("probe");

  if (tier === "moq") {
    const { createPlayer } = await import(modules.player);
    const player = createPlayer(container, { relayUrl: url, broadcast, muted: true });
    player.on("error", (error) => errors.push(error.message));
    const burned = burnedClock(container.querySelector("canvas"));
    // A message posted from an animation frame runs after the player has painted in it.
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      see(burned(), performance.timeOrigin + performance.now());
      if (Date.now() < until) requestAnimationFrame(() => channel.port2.postMessage(null));
    };
    requestAnimationFrame(() => channel.port2.postMessage(null));
  } else {
    const video = document.createElement("video");
    Object.assign(video, { muted: true, autoplay: true, playsInline: true });
    video.style.cssText = "width: 1280px; display: block";
    container.replaceChildren(video);
    const hls = new window.Hls({ lowLatencyMode: true });
    hls.on(window.Hls.Events.ERROR, (_, data) => errors.push(data.details));
    hls.loadSource(url);
    hls.attachMedia(video);
    const onFrame = (_, frame) => {
      const burned = burnedClock(video, video.videoWidth, video.videoHeight)();
      see(burned, performance.timeOrigin + frame.expectedDisplayTime);
      if (Date.now() < until) video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }

  await new Promise((resolve) => setTimeout(resolve, until - Date.now()));
  return { firstAt, shown, errors };
}

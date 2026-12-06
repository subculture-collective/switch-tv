// The MoQ player with the sound on. The headless shell plays no audio, so this file runs in
// the full browser.
import { expect, type Page, test } from "@playwright/test";
import type { Player } from "../player/index.ts";
import { subscribeUrl } from "./stack.ts";

test.use({
  channel: "chromium",
  // Lets the audio context start without a click.
  launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
});

declare global {
  interface Window {
    audible: Player;
    /** Pictures drawn on any canvas. */
    draws: number;
    /** What each gain node connected to the speakers plays. */
    analysers: AnalyserNode[];
  }
}

// Before #144 the sound never started in about one session in four, so three sessions.
for (const session of [1, 2, 3]) {
  test(`session ${session}: the sound plays and the picture keeps its frame rate while unmuted (#143, #144)`, async ({
    page,
  }) => {
    await countDrawsAndSound(page);
    // Served by the web app. One that Playwright fulfils itself may not reach loopback.
    await page.goto("/e2e/blank.html");
    const broadcast = "test.hang";
    await page.evaluate(
      async ({ module, relayUrl, broadcast }) => {
        const { createPlayer }: typeof import("../player/index.ts") = await import(module);
        const container = document.getElementById("probe") as HTMLElement;
        container.style.width = "1280px";
        window.audible = createPlayer(container, { relayUrl, broadcast, muted: true });
      },
      { module: "/player/index.ts", relayUrl: subscribeUrl(broadcast), broadcast },
    );
    await expect
      .poll(() => page.evaluate(() => window.draws), { timeout: 30_000 })
      .toBeGreaterThan(60);
    await page.evaluate(() => {
      window.audible.muted = false;
    });
    await page.waitForTimeout(2_000);

    // The test broadcast is 30 fps with a 440 Hz tone. Sampled for 5 s.
    const { fps, audible } = await page.evaluate(async () => {
      const samples = new Float32Array(2048);
      const before = window.draws;
      let loud = 0;
      for (let i = 0; i < 100; i++) {
        const analyser = window.analysers.at(-1);
        if (analyser) {
          analyser.getFloatTimeDomainData(samples);
          const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
          if (rms > 0.01) loud++;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return { fps: (window.draws - before) / 5, audible: loud / 100 };
    });
    console.log(`unmuted: ${fps} frames drawn a second, sound in ${Math.round(audible * 100)}%`);
    // A silent player measures 0; a working one 0.8 to 0.95, less on a busy host.
    expect(audible).toBeGreaterThan(0.6);
    expect(fps).toBeGreaterThan(25);
  });
}

async function countDrawsAndSound(page: Page) {
  await page.addInitScript(() => {
    window.draws = 0;
    const { drawImage } = CanvasRenderingContext2D.prototype;
    CanvasRenderingContext2D.prototype.drawImage = function (
      this: CanvasRenderingContext2D,
      ...args: unknown[]
    ) {
      window.draws++;
      return Reflect.apply(drawImage, this, args);
    } as typeof drawImage;
    window.analysers = [];
    const { connect } = AudioNode.prototype;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      if (this instanceof GainNode && args[0] instanceof AudioDestinationNode) {
        const analyser = this.context.createAnalyser();
        Reflect.apply(connect, this, [analyser]);
        window.analysers.push(analyser);
      }
      return Reflect.apply(connect, this, args);
    } as typeof connect;
  });
}

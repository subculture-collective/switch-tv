import { expect, type Page } from "@playwright/test";

/** Waits until the watch page shows moving, coloured video of the given size. */
export async function expectPlaying(page: Page, width: number, height: number): Promise<void> {
  // A canvas is 300x150 until the player resizes it to the decoded video.
  const canvas = page.locator("moq-watch canvas");
  await expect(canvas).toHaveJSProperty("width", width, { timeout: 30_000 });
  await expect(canvas).toHaveJSProperty("height", height);

  // The test pictures are colourful and the page background is black.
  await expect.poll(() => colouredShare(page)).toBeGreaterThan(0.3);

  // The picture keeps changing, so this is playback and not one stuck frame.
  const first = await canvas.screenshot();
  await expect.poll(async () => first.equals(await canvas.screenshot())).toBe(false);
}

/** Share of the canvas pixels, as shown on screen, that are clearly not black. */
async function colouredShare(page: Page): Promise<number> {
  const png = await page.locator("moq-watch canvas").screenshot();
  return page.evaluate(async (data) => {
    const blob = await (await fetch(`data:image/png;base64,${data}`)).blob();
    const image = await createImageBitmap(blob);
    const surface = new OffscreenCanvas(image.width, image.height).getContext("2d");
    if (!surface) throw new Error("no 2d context");
    surface.drawImage(image, 0, 0);
    const { data: rgba } = surface.getImageData(0, 0, image.width, image.height);
    let coloured = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) > 64) coloured++;
    }
    return coloured / (rgba.length / 4);
  }, png.toString("base64"));
}

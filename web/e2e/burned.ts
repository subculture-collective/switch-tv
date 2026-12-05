// Runs in the page: reads the clock burned into the video frame on screen by
// publishBarcode in wallclock.spec.ts.

const wrap = 2 ** 24;

/**
 * Returns a reader of the barcode on the player's 1280x720 canvas. The 32 blocks
 * along y 680-720 hold in bits 0-23 the Unix time in milliseconds mod 2^24, and in
 * bits 24-31 a check byte, so a half-painted frame never decodes.
 */
export function burnedClock(canvas: HTMLCanvasElement): () => number | undefined {
  const surface = new OffscreenCanvas(1280, 1).getContext("2d", { willReadFrequently: true });
  if (!surface) throw new Error("no 2d context");
  return () => {
    surface.drawImage(canvas, 0, 700, 1280, 1, 0, 0, 1280, 1);
    const row = surface.getImageData(0, 0, 1280, 1).data;
    let word = 0;
    for (let i = 0; i < 32; i++) {
      const green = row[(i * 40 + 20) * 4 + 1];
      if (green > 80 && green < 175) return undefined;
      if (green >= 175) word = (word | (1 << i)) >>> 0;
    }
    const value = word & 0xffffff;
    const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
    return check === word >>> 24 ? value : undefined;
  };
}

/** `time`, in Unix milliseconds, minus a burned clock reading from within 2.3 hours of it. */
export function sinceBurned(time: number, burned: number): number {
  return Math.round(((time % wrap) - burned + wrap * 1.5) % wrap) - wrap / 2;
}

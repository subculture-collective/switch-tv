// Reads the clock publish-barcode.ts burns into each video frame, from the frame
// on screen (in a page) or from a row of decoded pixels.

const wrap = 2 ** 24;

/**
 * Returns a reader of the barcode on a canvas or video showing the picture at the
 * given size, by default the player's 1280x720 canvas.
 */
export function burnedClock(
  picture: CanvasImageSource,
  width = 1280,
  height = 720,
): () => number | undefined {
  const surface = new OffscreenCanvas(width, 1).getContext("2d", { willReadFrequently: true });
  if (!surface) throw new Error("no 2d context");
  return () => {
    // One row through the middle of the strip.
    surface.drawImage(picture, 0, height - Math.round(height / 36), width, 1, 0, 0, width, 1);
    const row = surface.getImageData(0, 0, width, 1).data;
    return readBarcode((x) => row[x * 4 + 1], width);
  };
}

/**
 * Reads the barcode from one pixel row through its strip, `width` wide, given each
 * pixel's brightness. The 32 blocks in the bottom 1/18 of the picture hold in bits
 * 0-23 the Unix time in milliseconds mod 2^24, and in bits 24-31 a check byte, so a
 * half-painted frame never decodes.
 */
export function readBarcode(brightness: (x: number) => number, width: number): number | undefined {
  let word = 0;
  for (let i = 0; i < 32; i++) {
    const level = brightness(Math.floor(((i + 0.5) * width) / 32));
    if (level > 80 && level < 175) return undefined;
    if (level >= 175) word = (word | (1 << i)) >>> 0;
  }
  const value = word & 0xffffff;
  const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
  return check === word >>> 24 ? value : undefined;
}

/** `time`, in Unix milliseconds, minus a burned clock reading from within 2.3 hours of it. */
export function sinceBurned(time: number, burned: number): number {
  return Math.round(((time % wrap) - burned + wrap * 1.5) % wrap) - wrap / 2;
}

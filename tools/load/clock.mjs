// How far a stream's capture clock is from the clock burned into its pictures.
//
// Headless viewers can only date media by the catalog's clock, which `moq import
// ts` places somewhat after the picture was drawn, differently each session. The
// difference is measured by decoding the pictures themselves, and taken off the
// headless latencies, so that they start where the browsers' do.
import { spawnSync } from "node:child_process";
import { catalog, subscribe } from "../../services/transcode/subscribe.mjs";
import { readBarcode, sinceBurned } from "../../web/e2e/burned.ts";
import { frameWallClock } from "../../web/player/clock.ts";

/** The clock burned into each picture of fragmented MP4, `undefined` where unreadable. */
function burnedTimes(media, { width, height }) {
  // One pixel row through the middle of the barcode of every picture.
  const row = `crop=${width}:2:0:${height - Math.round(height / 36)},format=gray`;
  const args = `-v error -i pipe:0 -map 0:v -vf ${row} -fps_mode passthrough -f rawvideo pipe:1`;
  const decoded = spawnSync("ffmpeg", args.split(" "), { input: media, maxBuffer: 1 << 26 });
  const pictures = Math.floor(decoded.stdout.length / (width * 2));
  return Array.from({ length: pictures }, (_, i) =>
    readBarcode((x) => decoded.stdout[i * width * 2 + x], width),
  );
}

/**
 * The median, over a second or so of `broadcast`, of the catalog's capture time of
 * a picture minus the time burned into it, in milliseconds. `url` is the relay's,
 * with a token that may subscribe.
 */
export async function clockOffset(url, broadcast, size) {
  const read = await catalog(url, broadcast);
  const track = Object.keys(read.video.renditions)[0];
  const { frames, media } = await subscribe(url, broadcast, track, 1_500);
  const offsets = burnedTimes(media, size)
    .flatMap((burned, i) => {
      const capture = frameWallClock(read, frames[i]?.pts);
      return burned === undefined || capture === undefined ? [] : [sinceBurned(capture, burned)];
    })
    .sort((a, b) => a - b);
  if (offsets.length === 0) throw new Error(`no readable clock in ${broadcast}`);
  return offsets[offsets.length >> 1];
}

// A test publisher: ffmpeg draws the wall clock into each frame as a barcode
// (spikes/s1-impairment/publish-barcode.sh), at the moment the frame enters the
// encoder. burned.ts reads it back.
//
// Two settings keep the stream's timestamps on the wall clock, as a live encoder's are:
// - `-readrate_initial_burst 0.001`: ffmpeg 7.1 reads 0 as unset and sends the first 0.5 s at
//   once, which leaves every later timestamp 0.5 s ahead of real time.
// - `-pcr_period 20`: the importer places a frame between the program clock references either
//   side of it, so it holds each frame until the next one. ffmpeg's default spacing adds about
//   0.1 s.

/** ffmpeg's arguments for a stream with 1 s keyframes to `output`: FLV for RTMP, else MPEG-TS. */
export function barcodeArgs(
  output: string,
  { width = 1280, height = 720, bitrate = "3M" } = {},
): string[] {
  const value = "mod(floor(T*1000),16777216)";
  const bit = (n: string) => `mod(floor(${value}/pow(2,${n})),2)`;
  const check = `mod(${bit("(X-24)")}+${bit("(X-16)")}+${bit("(X-8)")}+mod(floor(165/pow(2,X-24)),2),2)`;
  const lum = `255*if(lt(X,24),${bit("X")},${check})`;
  const strip = height / 18;
  const graph = [
    "[0:v]settb=1/1000000,setpts=RTCTIME,split[a][b]",
    `[b]crop=32:2:0:0,format=gray,geq=lum='${lum}',scale=${width}:${strip}:flags=neighbor[code]`,
    `[a][code]overlay=0:${height - strip},settb=1/30,setpts=N[out]`,
  ].join(";");
  const container = output.startsWith("rtmp:")
    ? "-f flv"
    : "-f mpegts -pes_payload_size 0 -muxdelay 0 -pcr_period 20";
  const args = `-nostdin -hide_banner -loglevel warning -re -readrate_initial_burst 0.001
    -f lavfi -i testsrc2=size=${width}x${height}:rate=30 -f lavfi -i sine=frequency=440:sample_rate=48000
    -filter_complex GRAPH -map [out] -map 1:a -r 30
    -c:v libx264 -preset ultrafast -tune zerolatency -g 30 -keyint_min 30 -bf 0 -b:v ${bitrate}
    -c:a aac -b:a 128k ${container}`;
  return [...args.split(/\s+/).map((arg) => (arg === "GRAPH" ? graph : arg)), output];
}

// The ingest gateway end to end: publish as a streamer would, then check the
// watch page and a `moq` CLI subscriber, and that stopping ends the broadcast.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { expectPlaying } from "./player.ts";
import { streams, subscribeUrl } from "./stack.ts";

const moq = process.env.MOQ_BIN ?? fileURLToPath(new URL("../../.tools/bin/moq", import.meta.url));
const children: ChildProcess[] = [];

test.use({
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
});

// SIGINT lets ffmpeg close its SRT session. A killed one stays published until
// the listener times it out, into whatever runs next.
test.afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGINT");
      await exited;
    }),
  );
});

test("SRT streams from ffmpeg play, side by side, and end when stopped", async ({ page }) => {
  const watched = subscribe(streams.srt.name);
  const other = subscribe(streams.srtOther.name);
  const ffmpeg = publishSrt(streams.srt.srtUrl, "640x360");
  publishSrt(streams.srtOther.srtUrl, "320x180");

  await page.goto(`/?broadcast=${streams.srt.name}`);
  await expectPlaying(page, 640, 360);
  await expect.poll(watched.bytes).toBeGreaterThan(100_000);
  await expect.poll(other.bytes).toBeGreaterThan(100_000);
  expect(codecs(watched.media())).toEqual(["aac", "h264,640,360"]);
  expect(codecs(other.media())).toEqual(["aac", "h264,320,180"]);

  ffmpeg.kill("SIGINT");
  await expectEnded(watched.process);

  // The other stream is unaffected.
  const before = other.bytes();
  await expect.poll(other.bytes).toBeGreaterThan(before + 100_000);
});

test("a WHIP stream offered as OBS does plays and ends on DELETE", async ({ context, page }) => {
  // The viewer is already waiting when the stream starts.
  await page.goto(`/?broadcast=${streams.whip.name}`);
  const location = await publishWhip(await context.newPage());

  await expectPlaying(page, 640, 360);
  // Subscribes only now: a CLI export that starts before a WHIP stream can miss
  // its video track, which the pinned importer adds to the catalog after audio.
  const watched = subscribe(streams.whip.name);
  await expect.poll(watched.bytes).toBeGreaterThan(50_000);
  expect(codecs(watched.media())).toEqual(["h264,640,360", "opus"]);

  // OBS ends a stream by deleting the session. The peer connection stays up here,
  // so only the DELETE can be what ends the broadcast.
  const deleted = await fetch(new URL(location, streams.whip.whipUrl), { method: "DELETE" });
  expect(deleted.status).toBe(200);
  await expectEnded(watched.process);
});

test("a WHIP stream whose page closes without DELETE ends within 8 s (#103)", async ({
  context,
  page,
}) => {
  await page.goto(`/?broadcast=${streams.whip.name}`);
  const streamer = await context.newPage();
  await publishWhip(streamer);
  await expectPlaying(page, 640, 360);
  // Subscribes once the video track is in the catalog, as above.
  const watched = subscribe(streams.whip.name);
  await expect.poll(watched.bytes).toBeGreaterThan(50_000);

  // A closed tab sends no DELETE; the session ends when its ICE checks go unanswered.
  const closed = performance.now();
  await streamer.close();
  await expectEnded(watched.process, 8_000);
  console.log(`ended ${((performance.now() - closed) / 1_000).toFixed(1)} s after the page closed`);
});

/** Publishes the fake camera to the WHIP stream from `streamer`, as OBS offers it. Returns the session URL. */
async function publishWhip(streamer: Page): Promise<string> {
  await streamer.goto("/?broadcast=none.hang");
  const posted = streamer.waitForResponse(
    (r) => r.url() === streams.whip.whipUrl && r.request().method() === "POST",
  );
  await streamer.evaluate(async (whipUrl) => {
    const media = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 360 },
      audio: true,
    });
    const peer = new RTCPeerConnection();
    for (const track of media.getTracks()) {
      const transceiver = peer.addTransceiver(track, { direction: "sendonly" });
      if (track.kind !== "video") continue;
      // Offer H.264 only, as OBS does. The pinned moq CLI reads the video as the
      // offer's first codec, so a longer list can break the session.
      const video = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
      transceiver.setCodecPreferences(video.filter((c) => c.mimeType === "video/H264"));
      const parameters = transceiver.sender.getParameters();
      parameters.degradationPreference = "maintain-resolution";
      await transceiver.sender.setParameters(parameters);
    }
    await peer.setLocalDescription(await peer.createOffer());
    await new Promise<void>((resolve) => {
      if (peer.iceGatheringState === "complete") resolve();
      peer.onicegatheringstatechange = () => peer.iceGatheringState === "complete" && resolve();
    });
    const response = await fetch(whipUrl, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: peer.localDescription?.sdp,
    });
    if (response.status !== 201) throw new Error(`WHIP POST: ${response.status}`);
    await peer.setRemoteDescription({ type: "answer", sdp: await response.text() });
    // Keeps the connection alive after this function returns.
    Object.assign(window, { peer });
  }, streams.whip.whipUrl);
  // The browser hides Location from the page's script; Playwright sees it.
  return (await (await posted).allHeaders()).location;
}

/** Subscribes with the moq CLI, collecting the broadcast as MPEG-TS until it ends. */
function subscribe(broadcast: string) {
  const child = run(moq, [
    "--connect",
    subscribeUrl(broadcast),
    "--broadcast",
    broadcast,
    "export",
    "ts",
  ]);
  const chunks: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
  return {
    process: child,
    media: () => Buffer.concat(chunks),
    bytes: () => chunks.reduce((total, chunk) => total + chunk.length, 0),
  };
}

function publishSrt(url: string, size: string): ChildProcess {
  return run("ffmpeg", [
    ..."-nostdin -hide_banner -loglevel warning -re".split(" "),
    ...["-f", "lavfi", "-i", `testsrc2=size=${size}:rate=30`],
    ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"],
    ..."-c:v libx264 -preset ultrafast -tune zerolatency -g 30 -bf 0 -c:a aac".split(" "),
    ...["-f", "mpegts", url],
  ]);
}

function run(command: string, args: string[]): ChildProcess {
  // moq refuses to start with an unknown MOQ_* variable in its environment.
  const env = { ...process.env, MOQ_BIN: undefined };
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  return child;
}

/** The streams ffprobe finds, as sorted `codec[,width,height]` lines. */
function codecs(media: Buffer): string[] {
  const probe = spawnSync(
    "ffprobe",
    "-v error -show_entries stream=codec_name,width,height -of csv=p=0 -".split(" "),
    { input: media, encoding: "utf8" },
  );
  // ffprobe lists each stream twice for MPEG-TS: under its program and on its own.
  return [...new Set(probe.stdout.split("\n").filter(Boolean))].sort();
}

/** A subscriber exits when its broadcast ends, which must be within `timeout` ms of stopping. */
async function expectEnded(subscriber: ChildProcess, timeout = 5_000): Promise<void> {
  await expect.poll(() => subscriber.exitCode ?? subscriber.signalCode, { timeout }).not.toBeNull();
}

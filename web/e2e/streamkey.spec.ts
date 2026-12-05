// Stream keys end to end: a streamer makes a key on the account page and replaces it,
// then publishes over SRT, RTMP and WHIP with no key, the replaced key and the current
// key. Only the current key goes live.
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { expectPlaying } from "./player.ts";
import { keyed, subscribeUrl } from "./stack.ts";
import { publishRtmp, publishSrt, signUpStreamer } from "./streamer.ts";

const moq = process.env.MOQ_BIN ?? fileURLToPath(new URL("../../.tools/bin/moq", import.meta.url));
const children: ChildProcess[] = [];

test.use({
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
});

test.afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGINT");
});

test("only the current stream key publishes, over SRT, RTMP and WHIP", async ({
  context,
  page,
}) => {
  test.setTimeout(180_000);
  const [replaced, current] = await makeKeys(page);
  const watched = subscribe(keyed.name);

  // SRT: the gateway rejects the handshake, so ffmpeg gives up at once.
  for (const key of ["", replaced]) {
    await expectRefused(
      publish(publishSrt(keyed.srtUrl(key))),
      `SRT with key "${key && "replaced"}"`,
    );
  }
  expect(watched.bytes()).toBe(0);

  const ffmpeg = publish(publishSrt(keyed.srtUrl(current)));
  await expect.poll(watched.bytes).toBeGreaterThan(50_000);
  ffmpeg.kill("SIGINT");
  await expectEnded(watched.process);

  // RTMP: the gateway answers the publish with an error status.
  const rtmpWatched = subscribe(keyed.name);
  for (const key of ["", replaced]) {
    await expectRefused(
      publish(publishRtmp(keyed.rtmpUrl(key))),
      `RTMP with key "${key && "replaced"}"`,
    );
  }
  expect(rtmpWatched.bytes()).toBe(0);

  const rtmp = publish(publishRtmp(keyed.rtmpUrl(current)));
  const viewer = await context.newPage();
  await viewer.goto(`/?broadcast=${keyed.name}`);
  await expectPlaying(viewer, 640, 360);
  await expect.poll(rtmpWatched.bytes).toBeGreaterThan(50_000);
  await viewer.close();
  rtmp.kill("SIGINT");
  await expectEnded(rtmpWatched.process);

  // WHIP: a refused offer gets 401 and no session.
  const streamer = await context.newPage();
  await streamer.goto("/?broadcast=none.hang");
  expect(await offerWhip(streamer, "")).toBe(401);
  expect(await offerWhip(streamer, replaced)).toBe(401);
  expect(await offerWhip(streamer, current)).toBe(201);
  const whipWatched = subscribe(keyed.name);
  await expect.poll(whipWatched.bytes, { timeout: 20_000 }).toBeGreaterThan(20_000);
  await streamer.close();
});

/** Signs up the stream's owner, makes them a streamer, and makes and replaces a key. */
async function makeKeys(page: Page): Promise<[string, string]> {
  await signUpStreamer(page, keyed.owner);
  const section = page.getByRole("region", { name: "Stream key" });
  await expect(section).toContainText(`no stream key for ${keyed.name}`);
  const value = section.getByLabel(/New key/);

  await section.getByRole("button", { name: "Make a stream key" }).click();
  await expect(value).not.toHaveValue("");
  const first = await value.inputValue();
  await section.getByRole("button", { name: "Replace the stream key" }).click();
  await expect(value).not.toHaveValue(first);
  const second = await value.inputValue();
  // Reloading shows when the key was made, never the key.
  await page.reload();
  await expect(section).toContainText(`Your key for ${keyed.name} was made`);
  await expect(section.getByLabel(/New key/)).toBeHidden();
  return [first, second];
}

/** Offers a WHIP stream from the page's camera, as ingest.spec.ts does, and returns the status. */
async function offerWhip(page: Page, key: string): Promise<number> {
  return page.evaluate(
    async ({ whipUrl, key }) => {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 360 },
        audio: true,
      });
      const peer = new RTCPeerConnection();
      for (const track of media.getTracks()) {
        const transceiver = peer.addTransceiver(track, { direction: "sendonly" });
        if (track.kind !== "video") continue;
        const video = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
        transceiver.setCodecPreferences(video.filter((c) => c.mimeType === "video/H264"));
      }
      await peer.setLocalDescription(await peer.createOffer());
      await new Promise<void>((resolve) => {
        if (peer.iceGatheringState === "complete") resolve();
        peer.onicegatheringstatechange = () => peer.iceGatheringState === "complete" && resolve();
      });
      const headers: Record<string, string> = { "Content-Type": "application/sdp" };
      if (key) headers.Authorization = `Bearer ${key}`;
      const response = await fetch(whipUrl, {
        method: "POST",
        headers,
        body: peer.localDescription?.sdp,
      });
      if (response.status !== 201) {
        peer.close();
        return response.status;
      }
      await peer.setRemoteDescription({ type: "answer", sdp: await response.text() });
      // Keeps the connection alive after this function returns.
      Object.assign(window, { peer });
      return response.status;
    },
    { whipUrl: keyed.whipUrl, key },
  );
}

/** Subscribes with the moq CLI and counts the bytes of the broadcast until it ends. */
function subscribe(broadcast: string) {
  const child = run(moq, [
    "--connect",
    subscribeUrl(broadcast),
    "--broadcast",
    broadcast,
    "export",
    "ts",
  ]);
  let bytes = 0;
  child.stdout?.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
  });
  return { process: child, bytes: () => bytes };
}

/** Has the test stop the publisher when it ends. */
function publish(ffmpeg: ChildProcess): ChildProcess {
  children.push(ffmpeg);
  return ffmpeg;
}

function run(command: string, args: string[]): ChildProcess {
  // moq refuses to start with an unknown MOQ_* variable in its environment.
  const env = { ...process.env, MOQ_BIN: undefined };
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  return child;
}

/** A refused ffmpeg gives up at once. */
async function expectRefused(ffmpeg: ChildProcess, what: string): Promise<void> {
  await expect.poll(() => ffmpeg.exitCode, { timeout: 10_000 }).not.toBeNull();
  expect(ffmpeg.exitCode, what).not.toBe(0);
}

async function expectEnded(subscriber: ChildProcess): Promise<void> {
  await expect
    .poll(() => subscriber.exitCode ?? subscriber.signalCode, { timeout: 5_000 })
    .not.toBeNull();
}

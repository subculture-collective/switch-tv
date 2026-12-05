// Stream keys end to end: a streamer makes a key on the account page and replaces it,
// then publishes over SRT and WHIP with no key, the replaced key and the current key.
// Only the current key goes live.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { control, keyed, relayUrl } from "./stack.ts";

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

test("only the current stream key publishes, over SRT and WHIP", async ({ context, page }) => {
  test.setTimeout(120_000);
  const [replaced, current] = await makeKeys(page);
  const watched = subscribe(keyed.name);

  // SRT: the gateway rejects the handshake, so ffmpeg gives up at once.
  for (const key of ["", replaced]) {
    const ffmpeg = publishSrt(keyed.srtUrl(key));
    await expect.poll(() => ffmpeg.exitCode, { timeout: 10_000 }).not.toBeNull();
    expect(ffmpeg.exitCode, `SRT with key "${key && "replaced"}"`).not.toBe(0);
  }
  expect(watched.bytes()).toBe(0);

  const ffmpeg = publishSrt(keyed.srtUrl(current));
  await expect.poll(watched.bytes).toBeGreaterThan(50_000);
  ffmpeg.kill("SIGINT");
  await expectEnded(watched.process);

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
  const email = `${keyed.owner}@example.com`;
  const status = page.getByRole("status");
  await page.goto(control.accountUrl);
  const signUp = page.getByRole("form", { name: "Sign up" });
  await signUp.getByLabel("Email").fill(email);
  await signUp.getByLabel("Name").fill(keyed.owner);
  await signUp.getByLabel("Password").fill("correct horse battery");
  await signUp.getByRole("button", { name: "Sign up" }).click();
  await expect(status).toHaveText(/check your email/);
  let link: string | undefined;
  await expect.poll(async () => (link = await verifyLink(email))).toBeTruthy();

  const setRole = spawnSync(control.bin, ["set-role", email, "streamer"], {
    env: { ...process.env, DATABASE_URL: control.databaseUrl },
    encoding: "utf8",
  });
  expect(setRole.status, setRole.stderr).toBe(0);

  await page.goto("about:blank");
  await page.goto(link as string);
  await expect(status).toHaveText(`signed in as ${keyed.owner} (streamer)`);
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

async function verifyLink(address: string): Promise<string | undefined> {
  const files = (await readdir(control.mailDir).catch(() => [])).sort().reverse();
  for (const file of files) {
    const mail = JSON.parse(await readFile(path.join(control.mailDir, file), "utf8"));
    if (mail.to === address)
      return mail.text.match(/http:\/\/localhost:\d+\/account\.html#verify=[\w-]+/)?.[0];
  }
  return undefined;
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
  const child = run(moq, ["--connect", relayUrl, "--broadcast", broadcast, "export", "ts"]);
  let bytes = 0;
  child.stdout?.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
  });
  return { process: child, bytes: () => bytes };
}

function publishSrt(url: string): ChildProcess {
  return run("ffmpeg", [
    ..."-nostdin -hide_banner -loglevel warning -re".split(" "),
    ...["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30"],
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

async function expectEnded(subscriber: ChildProcess): Promise<void> {
  await expect
    .poll(() => subscriber.exitCode ?? subscriber.signalCode, { timeout: 5_000 })
    .not.toBeNull();
}

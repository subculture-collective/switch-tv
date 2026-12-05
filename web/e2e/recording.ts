// A stream recorded to the run's Garage, for vod.spec.ts and clip.spec.ts: the barcode test
// picture published to the relay, and services/recorder.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { barcodeArgs } from "./publish-barcode.ts";
import { moq, moqEnv, publishUrl, recordings, relayAuth, relayUrl } from "./stack.ts";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The barcode test picture, published to the relay; kill the returned encoder to end it. */
export function publishBarcode(stream: string, children: ChildProcess[]): ChildProcess {
  const encoder = spawn("ffmpeg", barcodeArgs("-"), { stdio: ["ignore", "pipe", "ignore"] });
  const importer = spawn(
    moq,
    ["--connect", publishUrl(stream), "--broadcast", stream, "import", "ts"],
    { env: moqEnv, stdio: [encoder.stdout, "ignore", "ignore"] },
  );
  // The importer has its own end of the pipe; left open here, ffmpeg would block on it.
  encoder.stdout?.destroy();
  children.push(encoder, importer);
  return encoder;
}

/** services/recorder for one stream with no ladder, into the run's Garage. */
export function record(stream: string, children: ChildProcess[]) {
  const child = spawn(file("../../services/recorder/recorder.sh"), [`${stream}:source-only`], {
    env: {
      ...process.env,
      RELAY_URL: relayUrl,
      RELAY_SIGNING_KEY: relayAuth.signingKey,
      ...recordings.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (chunk) => {
      output = (output + chunk).slice(-16_000);
    });
  }
  children.push(child);
  return {
    child,
    log: () => `recorder:\n${output}`,
    /** Whether it records both the picture and the sound. */
    started: () => /\/source\/ <- .*\/audio\/ <- |\/audio\/ <- .*\/source\/ <- /s.test(output),
  };
}

export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

export async function stopAll(children: ChildProcess[]): Promise<void> {
  await Promise.all(children.splice(0).map(stop));
}

// Relay tokens (#26): the relay refuses anonymous, expired and wrong-scope tokens, the
// control plane hands each viewer a token for one broadcast, and the player renews it
// before it expires without stopping the picture.
import { spawn } from "node:child_process";
import { expect, test } from "@playwright/test";
import type { Player, PlayerError } from "../player/index.ts";
import type { SessionReply } from "../src/session.ts";
import { control, moq, moqEnv, relayAuth, relayToken, relayUrl } from "./stack.ts";

declare global {
  interface Window {
    renewing: { player: Player; errors: PlayerError[]; sessions: number };
  }
}

/** Runs the moq CLI for at most `ms`; resolves with its exit code, or null if it ran out. */
function moqRun(args: string[], ms: number, stdin = false) {
  const child = spawn(moq, args, {
    env: moqEnv,
    stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    }),
  );
  return { child, done };
}

/** Fetches the test broadcast's catalog through `url`. */
function catalog(url: string) {
  return moqRun(["--connect", url, "--broadcast", "test.hang", "fetch", "catalog.json"], 5_000)
    .done;
}

const withToken = (token: string) => `${relayUrl}/?jwt=${token}`;

test.describe("the relay", () => {
  test("serves a subscriber whose token names the broadcast", async () => {
    const { code, stdout } = await catalog(withToken(relayToken({ subscribe: ["test.hang"] })));
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toHaveProperty("video");
  });

  test("refuses an anonymous subscriber", async () => {
    const { code, stdout } = await catalog(relayUrl);
    expect(code).not.toBe(0);
    expect(stdout).toBe("");
  });

  test("refuses an expired token", async () => {
    const expires = Math.floor(Date.now() / 1000) - 10;
    const token = relayToken({ subscribe: ["test.hang"], expires });
    const { code, stdout } = await catalog(withToken(token));
    expect(code).not.toBe(0);
    expect(stdout).toBe("");
  });

  test("shows a token for another broadcast nothing of this one", async () => {
    const { code, stdout } = await catalog(withToken(relayToken({ subscribe: ["other.hang"] })));
    expect(code).not.toBe(0);
    expect(stdout).toBe("");
  });

  test("carries a broadcast only from a publisher with a token for it", async () => {
    // Publishes a few seconds of media to `broadcast` through `url`, and reports whether a
    // subscriber allowed to watch it sees its catalog meanwhile.
    const reaches = async (url: string, broadcast: string) => {
      const importer = moqRun(
        ["--connect", url, "--broadcast", broadcast, "import", "ts"],
        10_000,
        true,
      );
      const ffmpeg = spawn(
        "ffmpeg",
        [
          ..."-nostdin -hide_banner -loglevel error -re -f lavfi".split(" "),
          ...["-i", "testsrc2=size=320x180:rate=30", "-t", "8"],
          ..."-c:v libx264 -preset ultrafast -g 30 -bf 0 -f mpegts -".split(" "),
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      ffmpeg.stdout.pipe(importer.child.stdin as NodeJS.WritableStream);
      // Writing into an importer that has just stopped is not a failure.
      importer.child.stdin?.on("error", () => {});
      try {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        const viewer = withToken(relayToken({ subscribe: [broadcast] }));
        const args = ["--connect", viewer, "--broadcast", broadcast, "fetch", "catalog.json"];
        const { stdout } = await moqRun(args, 4_000).done;
        return stdout !== "";
      } finally {
        ffmpeg.kill("SIGKILL");
        importer.child.kill("SIGKILL");
        await importer.done;
      }
    };
    expect(
      await reaches(withToken(relayToken({ publish: ["allowed.hang"] })), "allowed.hang"),
    ).toBe(true);
    expect(await reaches(relayUrl, "anonymous.hang")).toBe(false);
    const viewerToken = withToken(relayToken({ subscribe: ["viewer.hang"] }));
    expect(await reaches(viewerToken, "viewer.hang")).toBe(false);
    const otherToken = withToken(relayToken({ publish: ["someone-else.hang"] }));
    expect(await reaches(otherToken, "intruder.hang")).toBe(false);
  });

  test("closes a session when its token expires", async ({ page }) => {
    await page.goto("/e2e/blank.html");
    const url = withToken(relayToken({ subscribe: ["test.hang"], ttl: "4s" }));
    const error = await page.evaluate(
      async ({ module, relayUrl }) => {
        const { createPlayer }: typeof import("../player/index.ts") = await import(module);
        const player = createPlayer(document.getElementById("probe") as HTMLElement, {
          relayUrl,
          broadcast: "test.hang",
          muted: true,
        });
        return new Promise<PlayerError>((resolve) => player.on("error", resolve));
      },
      { module: "/player/index.ts", relayUrl: url },
    );
    expect(error.code).toBe("connection");
  });
});

test.describe("the session endpoint", () => {
  test("hands a viewer the relay URL and a short token for one broadcast", async () => {
    const response = await fetch(`${control.apiUrl}/api/session?broadcast=test.hang`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const reply = (await response.json()) as SessionReply;
    expect(reply.broadcast).toBe("test.hang");
    expect(reply.relay_url).toBe(relayUrl);
    expect(reply.expires_in).toBeGreaterThan(0);
    expect(reply.expires_in).toBeLessThanOrEqual(relayAuth.viewerTtlSeconds);
    const claims = JSON.parse(Buffer.from(reply.token.split(".")[1], "base64url").toString());
    expect(claims.subscribe).toEqual(["test.hang/**"]);
    expect(claims.publish).toBeUndefined();

    // The token works on the relay.
    const { code } = await catalog(withToken(reply.token));
    expect(code).toBe(0);

    const bad = await fetch(`${control.apiUrl}/api/session?broadcast=a/b.hang`);
    expect(bad.status).toBe(400);
  });
});

test("the player renews its token without stopping the picture", async ({ page }) => {
  // Three token lifetimes, so the player renews at least twice.
  const watchMs = 3 * relayAuth.viewerTtlSeconds * 1000;
  test.setTimeout(watchMs + 60_000);
  await page.goto("/e2e/blank.html");
  await page.evaluate(
    async (modules) => {
      const { createPlayer }: typeof import("../player/index.ts") = await import(modules.player);
      const { relaySession }: typeof import("../src/session.ts") = await import(modules.session);
      const fetchToken = relaySession("/api/session", "test.hang");
      const state = { errors: [] as PlayerError[], sessions: 0 } as Window["renewing"];
      state.player = createPlayer(document.getElementById("probe") as HTMLElement, {
        session: () => {
          state.sessions++;
          return fetchToken();
        },
        broadcast: "test.hang",
        muted: true,
      });
      state.player.on("error", (error) => state.errors.push(error));
      window.renewing = state;
    },
    { player: "/player/index.ts", session: "/src/session.ts" },
  );
  await expect(page.locator("#probe canvas")).toHaveJSProperty("width", 1280, { timeout: 30_000 });

  const { longestStillMs, frames } = await page.evaluate(watchFrames, watchMs);
  const { errors, sessions } = await page.evaluate(() => ({
    errors: window.renewing.errors,
    sessions: window.renewing.sessions,
  }));
  const summary = `${sessions} tokens, ${frames} picture changes, longest still ${longestStillMs} ms`;
  test.info().annotations.push({ type: "renewal", description: summary });
  console.log(`renewal: ${summary}`);

  expect(sessions).toBeGreaterThanOrEqual(3);
  expect(errors).toEqual([]);
  // The test pattern changes every frame (30 fps). A token switch costs at most the
  // new subscription's first frame; the relay closing an expired session would cost
  // a reconnect and a refusal, and show as an error above.
  expect(longestStillMs).toBeLessThan(500);
});

/**
 * Runs in the page for `ms`: how often the picture changed, and the longest time it held
 * still, sampled on every animation frame from a small copy of the canvas.
 */
async function watchFrames(ms: number): Promise<{ longestStillMs: number; frames: number }> {
  const canvas = document.querySelector<HTMLCanvasElement>("#probe canvas");
  const surface = new OffscreenCanvas(64, 36).getContext("2d", { willReadFrequently: true });
  if (!canvas || !surface) throw new Error("no player canvas");
  let previous = "";
  let changedAt = performance.now();
  let longestStillMs = 0;
  let frames = 0;
  const end = changedAt + ms;
  while (performance.now() < end) {
    await new Promise(requestAnimationFrame);
    surface.drawImage(canvas, 0, 0, 64, 36);
    const pixels = surface.getImageData(0, 0, 64, 36).data;
    let hash = 0;
    for (let i = 0; i < pixels.length; i += 4) hash = (hash * 31 + pixels[i + 1]) | 0;
    const now = performance.now();
    if (String(hash) !== previous) {
      previous = String(hash);
      longestStillMs = Math.max(longestStillMs, Math.round(now - changedAt));
      changedAt = now;
      frames++;
    }
  }
  // A picture still frozen at the end counts too.
  longestStillMs = Math.max(longestStillMs, Math.round(performance.now() - changedAt));
  return { longestStillMs, frames };
}

// Publish Chromium's fake camera and microphone over WHIP, then hold for 20 s.
import { createRequire } from "node:module";
const require = createRequire("/home/shared/Work/Switch/moq/package.json");
const { chromium } = require("playwright");
const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const page = await browser.newPage();
await page.goto("http://127.0.0.1:15173/watch.html");
const state = await page.evaluate(async () => {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: true });
  const pc = new RTCPeerConnection();
  for (const t of stream.getTracks()) pc.addTransceiver(t, { direction: "sendonly" });
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((r) => { if (pc.iceGatheringState === "complete") r(); else pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && r(); setTimeout(r, 2000); });
  const res = await fetch("http://127.0.0.1:18080/w1.hang", { method: "POST", headers: { "Content-Type": "application/sdp" }, body: pc.localDescription.sdp });
  if (!res.ok) return `WHIP POST failed: ${res.status} ${await res.text()}`;
  await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
  await new Promise((r) => setTimeout(r, 4000));
  window._pc = pc;
  return `status ${res.status}, connection ${pc.connectionState}`;
});
console.log(state);
await page.waitForTimeout(20000);
await browser.close();

// Channel emotes end to end: a streamer uploads an emote on the account page, anyone can list
// it and fetch its image from the store, and the streamer deletes it. A file that is not an
// image is refused whatever its name says.
import { expect, test } from "@playwright/test";
import { unique } from "./accounts.ts";
import { control } from "./stack.ts";
import { signUpStreamer } from "./streamer.ts";

// A 1x1 PNG.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

test("a streamer uploads, lists and deletes an emote", async ({ page, playwright }) => {
  const name = `emo_${unique()}`;
  const channel = name.toLowerCase();
  await signUpStreamer(page, name);
  const section = page.getByRole("region", { name: "Emotes" });
  const form = section.getByRole("form", { name: "Add an emote" });

  // The name says PNG; the bytes do not.
  await form.getByLabel("Code").fill("Fake");
  await form.getByLabel("Image").setInputFiles({
    name: "fake.png",
    mimeType: "image/png",
    buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
  });
  await form.getByRole("button", { name: "Add the emote" }).click();
  await expect(section.getByRole("alert")).toHaveText("image: need a PNG, GIF or WebP image");

  await form.getByLabel("Code").fill("Wave");
  await form
    .getByLabel("Image")
    .setInputFiles({ name: "wave.png", mimeType: "image/png", buffer: png });
  await form.getByRole("button", { name: "Add the emote" }).click();
  const list = section.getByRole("list", { name: "Your emotes" });
  const image = list.getByRole("img", { name: "Wave" });
  await expect(image).toBeVisible();
  await expect(section.getByRole("alert")).toBeHidden();
  // The browser decoded the image the store served.
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);

  // The list and the image need no session.
  const anonymous = await playwright.request.newContext({ baseURL: control.webUrl });
  const listed = await anonymous.get(`/api/channels/${channel}/emotes`);
  expect(listed.status()).toBe(200);
  const { emotes } = await listed.json();
  expect(emotes).toEqual([
    {
      code: "Wave",
      url: expect.stringMatching(/^\/api\/emotes\/.+\/Wave-[0-9a-f]{16}\.png$/),
      width: 1,
      height: 1,
    },
  ]);
  const served = await anonymous.get(emotes[0].url);
  expect(served.status()).toBe(200);
  expect(served.headers()["content-type"]).toBe("image/png");
  expect(served.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  expect(Buffer.compare(await served.body(), png)).toBe(0);

  // It stays after a reload, and goes when removed.
  await page.reload();
  await expect(image).toBeVisible();
  await section.getByRole("button", { name: "Remove Wave" }).click();
  await expect(list).toBeHidden();
  expect((await (await anonymous.get(`/api/channels/${channel}/emotes`)).json()).emotes).toEqual(
    [],
  );
  expect((await anonymous.get(emotes[0].url)).status()).toBe(404);
  await anonymous.dispose();
});

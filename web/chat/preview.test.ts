import assert from "node:assert/strict";
import test from "node:test";
import { loadPreview } from "./preview.ts";

/** A server that gives these answers in turn, and keeps the paths it was asked for. */
function server(...answers: [status: number, body?: object][]) {
  const paths: string[] = [];
  const get = async (path: string) => {
    paths.push(path);
    const [status, body] = answers[paths.length - 1];
    return Response.json(body ?? {}, { status });
  };
  return { paths, get };
}

test("asks for a link once", async () => {
  const { paths, get } = server([200, { site: "example.com", title: "Hello" }]);
  const href = "https://example.com/a?b=1&c=2";
  const both = await Promise.all([loadPreview(href, get), loadPreview(href, get)]);
  assert.deepEqual(both[0], { site: "example.com", title: "Hello" });
  assert.equal(both[1], both[0]);
  assert.deepEqual(paths, ["/api/preview?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c%3D2"]);
});

test("a link without a preview is not asked for again", async () => {
  const { paths, get } = server([404]);
  assert.equal(await loadPreview("https://example.com/none", get), null);
  assert.equal(await loadPreview("https://example.com/none", get), null);
  assert.equal(paths.length, 1);
});

test("asks again after an error", async () => {
  const { get } = server([429], [200, { site: "example.com" }]);
  await assert.rejects(loadPreview("https://example.com/busy", get));
  assert.deepEqual(await loadPreview("https://example.com/busy", get), { site: "example.com" });
});

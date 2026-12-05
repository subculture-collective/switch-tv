import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { pageUrl, parseStream, Whip } from "./mixer.mjs";

test("a stream names its broadcast, mix port and room", () => {
  assert.deepEqual(parseStream("alice.hang:4605"), {
    broadcast: "alice.hang",
    room: "alice",
    whipUrl: "http://127.0.0.1:4605/alice.hang",
  });
  assert.equal(parseStream("stage.hang:4605:st_abc").room, "st_abc");
  for (const bad of ["alice:4605", "Alice.hang:4605", "alice.hang", "alice.hang:0", "a.hang:1"]) {
    assert.throws(() => parseStream(bad), /want/, bad);
  }
});

test("the join token goes in the hash", () => {
  const url = new URL(
    pageUrl("http://h/compositor.html", { url: "ws://lk:1", token: "t.k" }, true),
  );
  assert.equal(url.search, "");
  const hash = new URLSearchParams(url.hash.slice(1));
  assert.equal(hash.get("url"), "ws://lk:1");
  assert.equal(hash.get("token"), "t.k");
  assert.equal(hash.get("clock"), "1");
});

test("a WHIP session is ended with DELETE, once, and a new offer ends the one before", async () => {
  const requests = [];
  let n = 0;
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers["content-type"] ?? ""}`.trim());
    if (req.method === "POST") {
      n++;
      res.writeHead(201, { Location: `/alice.hang/session-${n}` }).end(`answer ${n}`);
    } else res.writeHead(200).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const changes = [];
  const whip = new Whip(`http://127.0.0.1:${server.address().port}/alice.hang`, (on) =>
    changes.push(on),
  );
  try {
    assert.equal(await whip.offer("offer"), "answer 1");
    assert.equal(await whip.offer("offer"), "answer 2");
    await whip.end();
    await whip.end();
  } finally {
    server.close();
  }
  assert.deepEqual(requests, [
    "POST /alice.hang application/sdp",
    "DELETE /alice.hang/session-1",
    "POST /alice.hang application/sdp",
    "DELETE /alice.hang/session-2",
  ]);
  assert.deepEqual(changes, [true, false, true, false]);
});

test("a refused offer starts no session", async () => {
  const server = createServer((_req, res) => res.writeHead(409).end("busy"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const whip = new Whip(`http://127.0.0.1:${server.address().port}/alice.hang`);
  try {
    await assert.rejects(whip.offer("offer"), /WHIP 409: busy/);
    await whip.end();
  } finally {
    server.close();
  }
});

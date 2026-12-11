import assert from "node:assert/strict";
import { test } from "node:test";
import { sideLinks } from "./sidebar.ts";

test("lists Home and Browse", () => {
  assert.deepEqual(
    sideLinks(undefined).map((link) => link.label),
    ["Home", "Browse"],
  );
});

test("marks Browse as the current page on the directory, and Home never", () => {
  const current = sideLinks("directory").filter((link) => link.current);
  assert.deepEqual(
    current.map((link) => link.label),
    ["Browse"],
  );
  assert.equal(
    sideLinks(undefined).some((link) => link.current),
    false,
  );
});

test("Home goes to the home page and is current there, Browse stays the directory", () => {
  const home = sideLinks("home");
  assert.deepEqual(
    home.filter((link) => link.current).map((link) => link.label),
    ["Home"],
  );
  assert.equal(home[0].href, "/home.html");
  assert.equal(home[1].href, "/directory.html");
});

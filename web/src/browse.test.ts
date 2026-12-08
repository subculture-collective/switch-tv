import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browsePage,
  type Filters,
  filterChannels,
  filterOptions,
  noFilters,
  parseFilters,
  parseSort,
  sortChannels,
} from "./browse.ts";

const channels = [
  { broadcast: "a.hang", viewers: 1, started_at: "2026-12-08T10:00:00Z" },
  { broadcast: "b.hang", viewers: 5, started_at: "2026-12-08T08:00:00Z" },
  { broadcast: "c.hang", viewers: 5, started_at: "2026-12-08T12:00:00Z" },
  { broadcast: "d.hang", viewers: 0 },
];

test("the sort is read back, and an unknown one is viewers", () => {
  assert.equal(parseSort("?sort=recent"), "recent");
  assert.equal(parseSort("?sort=nope"), "viewers");
  assert.equal(parseSort(""), "viewers");
});

test("the viewers sort is left out of the address", () => {
  assert.equal(browsePage("viewers"), "/directory.html");
  assert.equal(browsePage("recent"), "/directory.html?sort=recent");
});

test("sorts by viewers with ties by name, or newest first", () => {
  const names = (sort: "viewers" | "recent") =>
    sortChannels(channels, sort).map((c) => c.broadcast);
  assert.deepEqual(names("viewers"), ["b.hang", "c.hang", "a.hang", "d.hang"]);
  // A channel with no start time goes last.
  assert.deepEqual(names("recent"), ["c.hang", "a.hang", "b.hang", "d.hang"]);
  // The list given is left as it was.
  assert.equal(channels[0]?.broadcast, "a.hang");
});

test("the filters are read back, and an unknown mature value is any", () => {
  assert.deepEqual(parseFilters("?lang=EN&tag=PB&mature=only"), {
    lang: "en",
    tag: "pb",
    mature: "only",
  });
  assert.deepEqual(parseFilters("?mature=nope"), noFilters);
  assert.deepEqual(parseFilters(""), noFilters);
});

test("the address keeps the sort and filters, leaving out the defaults", () => {
  assert.equal(browsePage("viewers", noFilters), "/directory.html");
  assert.equal(
    browsePage("recent", { lang: "en", tag: "pb", mature: "hide" }),
    "/directory.html?sort=recent&lang=en&tag=pb&mature=hide",
  );
});

test("channels are narrowed by language, tag and mature, without case", () => {
  const list = [
    { broadcast: "a", language: "en", tags: ["PB"], mature: false },
    { broadcast: "b", language: "de", tags: ["pb", "Race"], mature: true },
    { broadcast: "c" },
  ];
  const names = (f: Partial<Filters>) =>
    filterChannels(list, { ...noFilters, ...f }).map((c) => c.broadcast);
  assert.deepEqual(names({}), ["a", "b", "c"]);
  assert.deepEqual(names({ lang: "de" }), ["b"]);
  assert.deepEqual(names({ tag: "pb" }), ["a", "b"]);
  assert.deepEqual(names({ tag: "pb", lang: "en" }), ["a"]);
  assert.deepEqual(names({ mature: "only" }), ["b"]);
  assert.deepEqual(names({ mature: "hide" }), ["a", "c"]);
});

test("the options are the channels' languages and tags, plus a chosen one", () => {
  const list = [{ language: "EN", tags: ["Race", "PB"] }, { tags: ["pb"] }];
  assert.deepEqual(filterOptions(list, { ...noFilters, lang: "fr" }), {
    languages: ["en", "fr"],
    tags: ["pb", "race"],
  });
});

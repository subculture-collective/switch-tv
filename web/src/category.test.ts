import assert from "node:assert/strict";
import { test } from "node:test";
import { categoryPage, categorySlug, parseCategoryQuery } from "./category.ts";

test("a slug folds case, spaces and hyphens", () => {
  assert.equal(categorySlug("Just  Chatting"), "just-chatting");
  assert.equal(categorySlug(" just - chatting "), "just-chatting");
  assert.equal(categorySlug(""), "");
});

test("a category page keeps its tab and live sort, leaving out the defaults", () => {
  assert.equal(categoryPage("Just Chatting"), "/category.html?name=just-chatting");
  assert.equal(categoryPage("Chess", "videos"), "/category.html?name=chess&tab=videos");
  assert.equal(categoryPage("Chess", "live", "recent"), "/category.html?name=chess&sort=recent");
  assert.equal(categoryPage("Chess", "live", "viewers"), "/category.html?name=chess");
  assert.equal(categoryPage("Chess", "clips", "recent"), "/category.html?name=chess&tab=clips");
});

test("the query gives a slug and a tab, and an unknown tab is live", () => {
  assert.deepEqual(parseCategoryQuery("?name=Just+Chatting&tab=clips"), {
    slug: "just-chatting",
    tab: "clips",
  });
  assert.deepEqual(parseCategoryQuery("?name=go&tab=nope"), { slug: "go", tab: "live" });
  assert.deepEqual(parseCategoryQuery(""), { slug: "", tab: "live" });
});

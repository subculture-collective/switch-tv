import assert from "node:assert/strict";
import { test } from "node:test";
import { renewDelay, retryDelay } from "./renew.ts";

test("renews after three quarters of the token's lifetime", () => {
  assert.equal(renewDelay(600_000), 450_000);
  assert.equal(renewDelay(15_000), 11_250);
  assert.equal(renewDelay(500), 1_000);
  assert.equal(renewDelay(undefined), undefined);
  assert.equal(renewDelay(Number.POSITIVE_INFINITY), undefined);
});

test("backs off after failed renewals, up to ten seconds", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 9].map(retryDelay),
    [1_000, 2_000, 4_000, 8_000, 10_000, 10_000],
  );
});

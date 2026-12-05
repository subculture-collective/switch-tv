// When the MoQ engine fetches a new relay token. Kept apart from moq.ts so it can be tested
// without a browser.

/** Renew once this share of a token's lifetime has passed. */
const RENEW_AT = 0.75;
const MIN_RENEW_MS = 1_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 10_000;

/**
 * How long to wait before fetching the next token, for one that lasts `ttlMs` from when it
 * was fetched. The rest of the lifetime covers the fetch and the new connection, which must
 * be ready before the relay closes the old one at expiry. Undefined: the token never expires.
 */
export function renewDelay(ttlMs: number | undefined): number | undefined {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return undefined;
  return Math.max(MIN_RENEW_MS, Math.floor(ttlMs * RENEW_AT));
}

/** How long to wait after the `failures`th failed renewal in a row (1 for the first). */
export function retryDelay(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1));
}

// Relay tokens from the control plane's session endpoint (control/session).
import type { RelayGrant } from "../player/index.ts";

/** The session endpoint's reply. */
export interface SessionReply {
  broadcast: string;
  relay_url: string;
  /** Lets the viewer subscribe to this broadcast only. */
  token: string;
  expires_at: string;
  /** Seconds until the token expires. */
  expires_in: number;
  /** The LL-HLS playlist for the fallback tier, once the packager serves one. */
  hls_url?: string;
}

/**
 * The relay URL with the token as its `jwt` parameter, how long the token lasts, and the
 * LL-HLS playlist if there is one.
 */
export function grantFrom(reply: SessionReply): RelayGrant {
  const url = new URL(reply.relay_url);
  url.searchParams.set("jwt", reply.token);
  const grant: RelayGrant = { url: url.href, ttlMs: reply.expires_in * 1000 };
  if (reply.hls_url) grant.hlsUrl = reply.hls_url;
  return grant;
}

/** A `session` option for createPlayer that asks `endpoint` for a token for `broadcast`. */
export function relaySession(endpoint: string, broadcast: string): () => Promise<RelayGrant> {
  return async () => {
    const url = `${endpoint}?broadcast=${encodeURIComponent(broadcast)}`;
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`session endpoint answered ${response.status}`);
    return grantFrom((await response.json()) as SessionReply);
  };
}

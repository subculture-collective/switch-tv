# Spike S6: Cloudflare's MoQ relays

Issue #15 (A6). Run on 2026-12-05 (UTC) on Kvant. The owner decided the same day that Cloudflare is the outside MoQ relay vendor, so it will carry viewers outside the LAN. The question was what that requires: versions, auth, interop with our publisher and player, price, and whether a private relay needs a sales contact.

Nobody logged in to a Cloudflare account and nobody contacted Cloudflare. So no relay was provisioned: every live test used Cloudflare's public hosts, or Cloudflare's relay source built and run on loopback.

## Decision

1. **Reach Cloudflare over IETF moq-transport draft-18**, at `https://draft-18.cloudflare.mediaoverquic.com/<token>`, with the hang catalog unchanged. Cloudflare speaks no moq-lite. No version change is needed: the pinned `moq` CLI (650aae7) and player (`@moq/watch` 0.6.6, `@moq/net` 0.4.8) both speak draft-18. Our own paths stay on moq-lite-06 (S2).
2. **Don't send real viewers through it yet.** Two failures reproduce against Cloudflare's own relay source with our pinned clients, and neither happens with our relay held to the same draft:
   - the player often gets no picture when it joins a broadcast the relay already carries;
   - 30 s after a track loses its last viewer, the publisher's session closes with `protocol violation`. It reconnects about 1 s later.
3. **Cloudflare cannot do the planned per-viewer tokens.** A token covers a whole relay, a relay holds at most 10, and we can't sign our own. Use Cloudflare for public streams only, with a shared subscribe-only token that the session broker rotates. Anyone who copies that token can watch every broadcast on the relay until it expires or is revoked.
4. **Budget $0.05 per GB delivered.** It is free during the beta. There is no current price list; that figure comes from the August 2025 launch post.
5. **No sales contact is needed to start**, going by the docs: relays are self-serve in the dashboard and the API.

Before any viewer goes through Cloudflare, run [joins.sh](joins.sh) against a provisioned relay and require every viewer to get a picture and the publisher to stay connected.

## Answers

| Question | Answer |
|---|---|
| Drafts spoken | moq-transport 14, 16 and 18, one host each. Cloudflare recommends 18 for new deployments. |
| moq-lite | No. No Cloudflare host accepted `moq-lite-06` or `moql`. |
| Token auth | Yes, on provisioned relays: Cloudflare-signed tokens in the URL path. |
| Our publisher and player | They connect and play on draft-18, with the two failures above. Untested on a provisioned relay. |
| Price | Free during beta. Announced for general availability (August 2025): $0.05/GB outbound for self-serve customers. |
| Sales contact for a private relay | Not required by the docs. Not confirmed from inside an account. |

## Hosts and versions

[alpn.sh](alpn.sh) offered each host one ALPN at a time over QUIC.

| Host (`*.cloudflare.mediaoverquic.com`) | What it is | Accepted | Auth |
|---|---|---|---|
| `draft-18` | Recommended for new deployments | `moqt-18`, `h3` | Relay token |
| `draft-16` | For existing clients | `moqt-16`, `h3` | Relay token |
| `draft-14` | For existing clients | `moq-00`, `h3` | Demo streams need none |
| `relay` | Not in the docs; same address as `draft-16` | `moqt-16`, `h3` | Not tested further |
| `draft-18-interop` | One test instance for the [interop runner](https://github.com/englishm/moq-interop-runner), following moq-rs `draft-18-dev` | `moqt-18`, `h3` | None |
| `moq-ng` | Experimental relay, one instance, listed by the interop runner | `moqt-18`, `moqt-22`, `moqt-23`, `h3` | None |

- The pinned `moq` CLI offers moq-lite 01–06 and moq-transport 18, 20 and 22 (23 opt-in). It cannot talk to the draft-14 or draft-16 hosts.
- `@moq/net` 0.4.8 offers moq-transport 14–22 as well as moq-lite, so the player can use any of them. Offered moq-lite only, headless Chromium was refused by `draft-18`, `draft-18-interop` and `moq-ng`.
- Cloudflare documents no WebSocket fallback, and our two upgrade attempts failed (`draft-16` without a token: 403; `draft-18-interop`: 404). Plan on LL-HLS for a viewer whose network blocks UDP. Today a viewer outside the LAN reaches our own relay by WebSocket through the tunnel ([deploy/relay](../../deploy/relay/README.md)).
- Docs: draft-18 supports subscribe, publish, namespace advertisement and discovery, track subscription by prefix, FETCH (forwarded to the publisher) and TRACK_STATUS ([feature matrix](https://developers.cloudflare.com/moq/feature-matrix/), modified 2026-11-15).

## Auth

From [Use the MoQ API](https://developers.cloudflare.com/moq/use-the-api/) (modified 2026-11-15) and the [API reference](https://developers.cloudflare.com/api/resources/moq/), read 2026-12-05:

- A relay is created with `POST /accounts/{account_id}/moq/relays`, using a Cloudflare API token with **Account > MoQ > Edit**. Realtime permissions don't grant it.
- Creation returns a publish-and-subscribe token and a subscribe-only token. More come from `POST .../relays/{relay_id}/tokens` with `operations`, `expires` and `label`. Secrets are shown once.
- A token applies to the whole relay. There is no scoping by broadcast or namespace.
- Expiry defaults to one year, which is also the maximum. A relay holds at most 10 tokens, the default pair included. Tokens are revoked one at a time.
- The client puts the token in the URL path, so it appears in server access logs. Cloudflare says it plans to support the IETF in-band schemes (C4M, Privacy Pass) as they mature.
- We cannot bring our own signing keys.
- The one configurable relay setting is `upstreams`: external MOQT publishers the relay pulls from when it has no local publisher. It is set by `PUT` after creation.

Observed:

- `draft-18` and `draft-16` without a token closed the session with code 3, `scope resolution failed`.
- The docs publish a subscribe-only draft-16 token for their demo streams. With it in the URL path, our player's session stayed open and its catalog subscribe reached the relay's track lookup. The demo broadcast has no `catalog.json`, so nothing played.
- Against `draft-18` with no token or a made-up one, the player kept reconnecting and never treated the refusal as final. In 4 of 7 such runs headless Chromium 156's renderer crashed. We did not find the cause.

## Price

| Source | Date | What it says |
|---|---|---|
| [Docs](https://developers.cloudflare.com/moq/) | modified 2026-11-15 | "free to use during the beta period" |
| [Provisioning API post](https://blog.cloudflare.com/moq-relays/) | 2026-07-31 | Free at any scale during the preview; the API will change |
| [Launch post](https://blog.cloudflare.com/moq/) | 2025-08-22 | "In general availability, self-serve customers should expect to pay 5 cents/GB outbound with no cost for traffic sent towards Cloudflare." Enterprise: "usual pricing in line with regular media delivery pricing" |
| [Realtime pricing](https://developers.cloudflare.com/realtime/pricing/) | modified 2026-09-22 | Does not mention MoQ |

No general availability date is published. At the plan's 1.125 GB per viewer-hour, $0.05/GB is about $56 per 1,000 viewer-hours, or $16,900 for 300,000 viewers for an hour.

## Interop

The publisher was [scripts/publish-test-pattern.sh](../../scripts/publish-test-pattern.sh) (synthetic 720p30 test pattern and tone) under a random broadcast name. Publisher, CLI viewers and browser all ran on Kvant.

### One viewer at a time ([interop.sh](interop.sh))

| | `draft-18-interop` | `moq-ng` | Our relay, loopback |
|---|---|---|---|
| Negotiated | moq-transport-18 | moq-transport-22 | moq-lite-06, or 18 when held to it |
| CLI `export ts`, 15 s | 353 and 363 video frames | 312 video frames | 520 frames in a 20 s run |
| CLI `fetch catalog.json` | Works | Timed out after 12 s | Not run |
| Player picture | 720p, moving | 720p, moving | 720p, moving |
| Player latency, median | 206 ms | 208 ms | 105–129 ms (lite), 182–211 ms (draft-18) |
| Age of the frame on screen against its capture clock, median | 243 ms | 235 ms | 78–82 ms (lite), 109–113 ms (draft-18) |

The player's first `draft-18-interop` run took 30 s to show a picture, after a failed QUIC dial and a cancelled catalog subscribe. See the next section.

moq-dev's [public relay matrix](https://git.moq.dev/relays/) (run 2026-12-04 17:01 UTC, published packages, one join per cell) agrees for the single-viewer case: `draft-18-interop` passed all 7 cells, `moq-ng` 3 of 7, `draft-14` 0 of 7. It does not cover the production draft-18 host.

### Viewers joining one after another

One publisher stays up. A player joins, watches 8 s and leaves, and the next joins at once. A run counts as failed with no picture after 30 s.

| Relay | Got a picture | Time to picture (s) |
|---|---|---|
| Ours, moq-lite-06 | 8 of 8 | 0.6 every time |
| Ours, held to moq-transport-18 | 8 of 8 | 0.6 every time |
| Cloudflare's source (`draft-18-dev` 14f2eb1), loopback | 5 of 8 | 0.6, 2.1, –, 10.1, 4.1, –, 10.1, – |
| `draft-18-interop`, two series | 9 of 13 | 1.1, 1.6, –, 10.6, 2.1; 1.6, –, 11.6, 13.6, –, 11.1, –, 11.1 |
| `moq-ng` | 3 of 8 | 1.1, 2.1, –, 23.1, –, –, –, – |

### Late joiners while someone is watching ([joins.sh](joins.sh))

One `moq` CLI viewer watches throughout, so the relay never goes idle. The final run of the committed script:

| | Cloudflare's source, loopback | Ours, held to moq-transport-18 |
|---|---|---|
| Player joins, time to picture | 4.1 s, none in 30 s, 26.1 s, none in 30 s | 0.61, 0.58, 0.58, 0.59 s |
| CLI late joins, video frames in 12 s | 287, 291, 292 | 280, 285, 289 |
| Publisher sessions while viewers watched | 1 | 1 |
| Publisher sessions after 45 s with no viewer | 2 (closed with `protocol violation`) | 1 |

An earlier run against Cloudflare's source gave the same four player results.

The CLI joins late without trouble; the player does not. In the Cloudflare relay's log, the player subscribes to `catalog.json` with an absolute start at group 0, and the CLI with the Largest Object filter. We did not prove that this is the cause.

### The publisher drops after viewers leave

On loopback against Cloudflare's relay, each time the last viewer had been gone 30 s:

1. the relay logs `releasing upstream subscription for idle cached track` (its `--cache-idle-timeout`, 30 s by default);
2. within 1 ms the publisher logs `subscribe stream error err=invalid value`, then `session error err=protocol violation`, and closes the session;
3. it reconnects about 1 s later, and later viewers play.

This happened all three times a long enough gap followed a viewer (two 60 s gaps, then the 45 s one at the end of the committed `joins.sh`), and `draft-18-interop` showed the same publisher error three times in one series. A viewer joining around the drop has its catalog subscribe cancelled and waits for the reconnect, which is where the 10 s startups come from. With our relay the publisher kept one session throughout. Whether the relay sends something invalid or `moq` misreads it is open.

### Three viewers at once, 60 s

- `moq-ng`: all three played, 1,663–1,710 video frames each, one gap over 50 ms between them.
- `draft-18-interop`: one played (1,712 frames, no gaps). The other two never completed the QUIC dial in 30 s.

### QUIC dials

The pinned CLI, QUIC only, 6 s connect timeout:

| Host | Connected |
|---|---|
| `cdn.moq.dev` (moq-dev's relay, as a control) | 20 of 20 |
| `moq-ng` | 20 of 20 |
| `draft-18-interop` | 14 of 20 |
| `draft-18` | 42 of 50 (17 of 20, then 25 of 30) |

In the player a lost dial shows as a 4 s QUIC idle timeout and a retry, so those viewers start after 5 s or more. This was measured from one network. `openssl s_client -quic` also lost handshakes to Cloudflare's HTTP/3 test host (`cloudflare-quic.com`, 16 of 20), so the path from Kvant to Cloudflare may be the cause. Repeat from an outside network.

### Seen against our relay too, so not Cloudflare's

- A `moq` CLI viewer on moq-transport logs `session error err=protocol violation` when it is interrupted.
- `moq export ts` waits 2 s between the catalog and the media.

## What needs the owner's Cloudflare account

1. Create an API token with **Account > MoQ > Edit**.
2. Create a relay (dashboard: Media > Realtime > MoQ Relay, or the API) and keep both default tokens in the secret store.
3. Run the two scripts with the publish token as the relay URL and the subscribe token as `SUB_URL`:
   `SUB_URL=https://draft-18.cloudflare.mediaoverquic.com/<subscribe token> spikes/s6-cloudflare/joins.sh https://draft-18.cloudflare.mediaoverquic.com/<publish token>`
   Both tokens end up in process arguments on the machine that runs them; revoke them afterwards.
4. Check what only a real relay can show: that the subscribe token cannot publish; whether revoking or expiring a token ends open sessions (the docs say the relay reads it when the session opens); how many relays an account may create; whether the beta has usage limits or shows up on the bill.
5. Decide whether public-only streams with a shared viewer token are acceptable, or whether to ask Cloudflare (moq@cloudflare.com) for finer scopes.

## Not established

- Anything about a provisioned relay or the production draft-18 relay beyond its refusal without a token. The loopback build is Cloudflare's published branch; the deployed revision is unknown.
- Which side causes either failure. Neither is reported upstream yet; both reproduce with [run-cloudflare-relay.sh](run-cloudflare-relay.sh), which is the material for a report to [cloudflare/moq-rs](https://github.com/cloudflare/moq-rs) or [moq-dev/moq](https://github.com/moq-dev/moq). [cloudflare/moq-rs#243](https://github.com/cloudflare/moq-rs/issues/243) (SUBSCRIBE_NAMESPACE closing the session) did not reproduce: our namespace subscribes were accepted.
- How our relay would feed Cloudflare. Options are a second publish from ingest and transcode, a relay-to-relay link, or Cloudflare pulling from us through `upstreams` (which needs our relay reachable from the internet). None was tested.
- The MSF catalog through Cloudflare. We tested the hang catalog only.
- Safari, mobile networks, or any viewer outside Kvant.

## Revisit when

- A provisioned relay exists: run the checks under [What needs the owner's Cloudflare account](#what-needs-the-owners-cloudflare-account).
- Either failure is fixed in moq-rs or moq-dev, or the pinned moq-dev revision or `@moq/watch` version changes.
- Cloudflare announces general availability, a price list, finer token scopes or in-band auth.

## Reproduce

```sh
scripts/install-moq.sh && (cd web && npm ci && npx playwright install chromium)

# Against a public Cloudflare host
spikes/s6-cloudflare/interop.sh https://draft-18-interop.cloudflare.mediaoverquic.com/moq
spikes/s6-cloudflare/joins.sh https://moq-ng.cloudflare.mediaoverquic.com
spikes/s6-cloudflare/alpn.sh

# Against Cloudflare's relay on loopback
systemd-run --user --scope -p Slice=batch.slice spikes/s6-cloudflare/run-cloudflare-relay.sh
# in another shell:
CERT_SHA256=$(cat .tools/cf-relay/sha256) \
  spikes/s6-cloudflare/joins.sh https://127.0.0.1:4720 --connect-tls-insecure

# The control: our relay held to the same draft
MOQ_LISTEN=127.0.0.1:4700 MOQ_WEB_HTTP_LISTEN=127.0.0.1:4700 \
  .tools/bin/moq-relay --listen-version moq-transport-18 dev/relay.toml
# in another shell:
spikes/s6-cloudflare/joins.sh http://127.0.0.1:4700
```

The one-after-another and three-at-once series, and the dial counts, came from throwaway variations of these scripts that are not committed.

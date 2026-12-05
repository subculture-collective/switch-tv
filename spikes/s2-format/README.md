# Spike S2: MoQ media format

Issue #11 (A2). Run on 2026-12-04 on Kvant. The question was whether to ship moq-lite with hang, or the IETF MoQ Streaming Format (MSF) with LOC or CMAF packaging, which draft versions to pin, and what moving to the other later would cost.

## Decision

1. **Ship moq-lite with the hang catalog for our own paths:** ingest → relay → player. These are the versions `make dev` already pins and they negotiate `moq-lite-06`: moq-relay 0.17.19, moq-cli 0.14.20, `@moq/watch` 0.6.6.
2. **Keep the relay's IETF moq-transport drafts 18, 20 and 22 enabled** for third-party publishers and players. The relay bridges moq-transport and moq-lite sessions, so a third party never needs moq-lite.
3. **Do not enable `moq-lite-07-wip` or moq-transport draft 23.** Both are opt-in and unfinished upstream.
4. **Don't build on MSF yet.** The same stack can already read and write it: a broadcast whose name ends in `.msf` uses an MSF catalog, and LOC is a hang container option. Revisit when MSF reaches a revision that Cloudflare (S6, #15) and at least one other implementation serve.
5. **Pin protocol versions together.** A relay, CLI or player upgrade that changes the negotiated version goes in one PR with the e2e test.

The choice is less binding than the issue assumed. moq-dev treats MSF and LOC as formats it speaks alongside hang, not as a separate stack. Moving later mostly means renaming broadcasts to `.msf` and changing how the player reads the catalog. The relay forwards tracks and doesn't care about the catalog format.

## Evidence

### What the moq-dev stack supports (moq-dev/moq `445631096`, 2026-12-04, `doc/concept/standard.md`)

| Spec | Support |
|---|---|
| moq-transport | Drafts 18, 20 and 22 negotiated by ALPN; draft 23 only when named. Support is frozen at what a third party needs for live media: SETUP, auth token, live PUBLISH_NAMESPACE and SUBSCRIBE, one-group FETCH, and relaying between moq-transport and moq-lite. |
| MSF | Draft-01 read and written; draft-00 catalogs still decode. Selected by a `.msf` broadcast suffix. |
| LOC | A hang container kind. |
| moq-lite, hang | The project's own drafts (`draft-lcurley-moq-lite-04`, April 2026); where new features land. |

The docs expect the hang catalog and MSF to "likely converge".

### Interop test: MediaMTX v1.22.1 against moq-relay (source build 650aae7)

MediaMTX is the only other MoQ implementation I could run locally without a large build. Both directions failed:

| Direction | What happened | Cause |
|---|---|---|
| MediaMTX pulls `moqt://` from moq-relay | Draft 22 negotiated, then the relay closed with `PROTOCOL_VIOLATION` after MediaMTX's first `SUBSCRIBE` | MediaMTX closes its control stream (FIN) right after sending SETUP, which §6.3 forbids. With that fixed, the relay closes with `INVALID_REQUEST_ID`, because MediaMTX's client numbers its requests 1, 2, 3; §6.4.2.1 requires even IDs from 0. The empty namespace and the broadcast in `PATH` are fine: with both bugs fixed, the relay answers `SUBSCRIBE namespace=[] catalog` with `SUBSCRIBE_OK`. |
| moq CLI reads from MediaMTX's MoQ server | The CLI closed each session with `PROTOCOL_VIOLATION` right after the server SETUP | The same §6.3 control-stream FIN, on MediaMTX's server side. Its server SETUP carries no `PATH` or `AUTHORITY`. |

MediaMTX implements MSF **draft-00** (`internal/protocols/moq/catalog/catalog.go`), while moq-dev tracks draft-01. Even with the session fixed, the catalogs differ by a draft: MSF-01 makes `version` a string (`"draft-01"`), which MediaMTX's integer field can't parse.

Corrected on 2026-12-05. The first version of this table blamed the empty namespace and the SETUP parameters; a follow-up that fixed each bug in turn and checked draft-ietf-moq-transport-22 found the causes above. Both failures are MediaMTX bugs. Behind them are more gaps that still stop media flowing end to end:

- **MediaMTX:**
  - it can't decode the `LARGEST_OBJECT` parameter (§9.20.17);
  - it closes the session on requests it doesn't support, instead of answering NOT_SUPPORTED (§1.6);
  - it assumes one object per subgroup (§11.3.1);
  - it never answers `PUBLISH_NAMESPACE` (§4.1).
- **Spec gap:** §4.1 lets a subscriber subscribe without an announcement, and §1.6 lets a limited publisher skip announcing. moq-dev waits for an announcement that MediaMTX never sends.

Fixes and reports are prepared, but not filed.

### Upstream interop evidence

- moq-dev documents a nightly conformance run against Meta's Moxygen on draft 18 (`test/ietf-conformance`), but the "IETF conformance" workflow showed no recent runs on GitHub, so I can't confirm it currently passes.
- moq-dev's in-tree cross-language matrix (Rust, JS in Node, Bun and browser, Go, C++, GStreamer) passed 166 cells on 2026-12-04. Its only failures were the Python client failing to build ("publisher client unavailable"), not protocol errors. The run is red overall because of those.
- The S3 spike found an SRT version mismatch between moq-srt and MediaMTX. Unrelated to MoQ, but another sign that mixing implementations needs testing at each upgrade.

### Conclusion from the evidence

As of 2026-12-04, choosing the IETF format doesn't buy working interop. Two shipping implementations that both claim draft 22 couldn't exchange a broadcast in either direction. moq-lite with hang is the path with a complete, tested stack, and the relay's moq-transport bridge keeps the IETF door open.

## Cost of moving to MSF later

| Part | Change |
|---|---|
| Relay | None; it forwards tracks whatever the catalog. Keep moq-transport drafts enabled. |
| Ingest and transcode (moq CLI) | Publish broadcasts with a `.msf` suffix; choose LOC or CMAF containers. Test with each pinned CLI release. |
| Player | Read the MSF catalog instead of hang. `@moq/msf` 0.3.1 has the catalog types; check `@moq/watch` support when we move. |
| LL-HLS path (MediaMTX, S3) | None while it reads `moq export ts`. |
| Chat over MoQ (S5) | Track naming may change; decide in S5. |

## Revisit when

- MSF publishes a revision past draft-01 and moq-dev and Cloudflare both serve it, or
- hang and MSF converge upstream, or
- a partner needs to publish or play with a non-moq-dev implementation.

Report the MediaMTX failures upstream (bluenviron/mediamtx) before relying on MediaMTX for anything MoQ-related; it stays fine for SRT-to-LL-HLS.

## Reproduce

```sh
# Relay with protocol debug logs
MOQ_LISTEN=127.0.0.1:26443 MOQ_WEB_HTTP_LISTEN=127.0.0.1:26443 RUST_LOG=info,moq_net=debug moq-relay localhost.toml
MOQ_BIN=moq scripts/publish-test-pattern.sh http://127.0.0.1:26443 a2.hang

# MediaMTX v1.22.1 as a MoQ client (logLevel: debug)
#   paths: pull: source: moqt://127.0.0.1:26443/a2.hang, sourceFingerprint: <relay certificate.sha256>
# MediaMTX as a MoQ server
#   moq: true, moqHTTP2Address/moqHTTP3Address: 127.0.0.1:26892, srt input from ffmpeg on path "cam"
moq --connect https://127.0.0.1:26892/cam --connect-tls-insecure --broadcast cam export ts > out.ts
```

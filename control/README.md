# Control plane

The Go module for the control plane and the chat service. The chat service is
described in [deploy/chat](../deploy/chat/README.md). This file covers
`controld`: accounts and stream keys (the `auth` package) and the directory of
live channels (the `directory` package). The ingest gateway's key
check, `ingestd` and the `ingest` package, is described in
[services/ingest](../services/ingest/README.md#stream-keys).

## Run locally

```sh
make control   # Postgres on 127.0.0.1:4483, controld on 127.0.0.1:4484 and 4485
make dev       # in another terminal; the web app proxies /api to controld
```

Open <http://localhost:5180/account.html>. Use `localhost`, not `127.0.0.1`:
browsers refuse passkeys on an IP address. Emails are written as JSON files to
`.tools/control/mail-4484/`; open the link from the newest one. The Postgres data
stays in `.tools/control/db-4483/` between runs. `deploy/control/dev.sh` lists the
port and directory variables.

To make the first admin, sign up and confirm the address, then run:

```sh
cd control && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:4483/postgres go run ./cmd/controld set-role you@example.com admin
```

Use `streamer` instead of `admin` to try stream keys with `make ingest`. Live
channels are listed on <http://localhost:5180/directory.html>.

## Accounts

- **Sign-up** takes an email address, a display name (3 to 25 letters, digits or
  underscores, unique, shown in chat later) and a password of 12 to 128
  characters. The answer is the same whether or not the address already has an
  account; the owner of a used address gets an email saying so.
- **Email verification**: sign-up sends a link that works once and expires after
  24 hours. Following it confirms the address and signs the user in. Password
  sign-in is refused until the address is confirmed, and resends the link.
- **Passwords** are hashed with argon2id (RFC 9106's second recommended option:
  64 MiB, 3 passes, 4 lanes; at most 4 hashes run at once). A sign-in for an
  unknown address is checked against a dummy hash, so it takes as long as a wrong
  password.
- **Password reset** sends a link that works once and expires after an hour.
  Setting a new password ends every other session of the account.
- **Passkeys** (WebAuthn, through `github.com/go-webauthn/webauthn`) are added by
  a signed-in user and are discoverable, so signing in with one needs no email
  address. Users can list and remove their passkeys. The relying party ID is the
  host name of `PUBLIC_URL`.
- **Two-factor** (authenticator app, RFC 6238 TOTP: SHA-1, 6 digits, 30-second
  steps) is turned on from the account page: the current password makes a new
  secret, shown as a QR code and an `otpauth://` URI, and a code from the app
  confirms it. Turning it on ends every other session and shows 10 single-use
  backup codes once. After that a correct password (or a password reset link)
  gets a challenge, not a session: `POST /api/auth/sign-in/two-factor` with a code
  from the app or a backup code finishes the sign-in. Passkey sign-in skips the
  code. A password reset does not turn two-factor off.
  - The secret is sealed with AES-256-GCM under `TWO_FACTOR_KEY`, bound to the
    user ID; without the key two-factor cannot be turned on, and accounts that
    have it can sign in only with a backup code. Backup codes have 80 random
    bits and only their SHA-256 is stored; a used one is deleted.
  - A code is accepted one step either side of now, and each step only once
    (`last_step`), so an overheard code cannot be replayed.
  - A challenge lasts 5 minutes, works once and takes 3 wrong codes. Codes are
    also limited per account: 5, then one every 2 minutes, across sign-in and
    the account page.
  - Turning it off needs the password and a code; new backup codes need a code.
    Someone who lost both the app and the codes is helped by an operator, after
    checking who is asking: `controld disable-two-factor EMAIL`.
  - Codes and secrets are never logged; turning two-factor on or off is logged
    with the user ID.
- **Links** put their token in the URL fragment (`/account.html#verify=…`), which
  browsers do not send to servers, so the token stays out of proxy logs.

## Sessions and request safety

- A session is a random 256-bit token in the cookie `__Host-session`: `Secure`,
  `HttpOnly`, `SameSite=Lax`, `Path=/`. Postgres stores only its SHA-256.
- Sessions last 14 days (`SESSION_TTL`) from sign-in and are not extended. Signing
  out deletes the session on the server. Expired sessions, links, and passkey and
  two-factor challenges are pruned hourly.
- Cross-site request forgery: Go's `http.CrossOriginProtection` refuses requests
  that change state when `Sec-Fetch-Site` or `Origin` shows another origin, and
  request bodies must be `application/json`, which HTML forms cannot send. The
  web app must therefore reach `/api` on its own origin, through the Vite proxy
  locally and a reverse proxy in production.
- Rate limits, kept in memory per instance: 30 requests at once and then one
  every 2 seconds per client address on the endpoints that need no session;
  5 password sign-ins and then one every 3 minutes per email address; 3 emails
  and then one every 10 minutes per address. A refused request gets 429 with
  `Retry-After`.
- Passwords, tokens and email addresses are not logged. Unexpected errors are
  logged without request bodies, and role changes are logged with user IDs.

## Roles

Each user has one role: `viewer` (the default), `streamer`, `moderator` or
`admin`. The role is read on every request, so a change applies at once.

| Endpoints | Allowed |
|---|---|
| `/api/me`, `/api/chat/token`, `/api/passkeys…`, `POST /api/clips`, `PATCH /api/clips/{id}` | any signed-in user |
| `GET /api/follows`, `PUT` and `DELETE /api/channels/{channel}/follow` | any signed-in user; see [Follows](#follows) |
| `/api/stream-key`, `/api/stage/room`, `/api/stage/invites` | streamer, admin |
| `POST` and `DELETE /api/channels/{channel}/emotes…` | the channel's streamer, any admin; see [Emotes](#emotes) |
| `PUT /api/channels/{channel}/info` | the channel's streamer, any admin; see [Channel info](#channel-info) |
| `POST /api/reports` | any signed-in user; see [Reports](#reports) |
| `GET /api/preview` | any signed-in user; see [Link previews](#link-previews) |
| `GET /api/reports` | moderator, admin |
| `/api/moderation/…` | moderator, admin |
| `/api/admin/…` | admin |

No session gets 401; the wrong role gets 403. Admins cannot change their own
role, so at least one admin remains.

## Chat

`GET /api/chat/token` gives the signed-in user a token that connects them to the
chat gateways, with their account ID, name and current role. It lasts 5 minutes.
See [deploy/chat](../deploy/chat/README.md#identity).

## API

All bodies are JSON. Errors are `{"error": "…"}`.

| Method and path | Body | Result |
|---|---|---|
| `POST /api/auth/sign-up` | `email`, `name`, `password`, `birth_date` (YYYY-MM-DD) | 202; sends a link; 400 under 13 |
| `POST /api/auth/verify-email` | `token` | 200 user, signed in |
| `POST /api/auth/sign-in` | `email`, `password` | 200 user, signed in; 202 `two_factor_required`, `challenge` when two-factor is on; 401; 403 if unconfirmed |
| `POST /api/auth/sign-in/two-factor` | `challenge`, `code` (app or backup code) | 200 user, signed in; 401 wrong code; 400 expired or used challenge; 429 |
| `POST /api/auth/sign-out` | | 204 |
| `POST /api/auth/password-reset` | `email` | 202; sends a link if the account exists |
| `POST /api/auth/password-reset/confirm` | `token`, `password` | 200 user, signed in; 202 challenge as sign-in when two-factor is on |
| `POST /api/auth/passkey/begin` | | `challenge_id`, `options` for `navigator.credentials.get` |
| `POST /api/auth/passkey/finish` | `challenge_id`, `credential` | 200 user, signed in |
| `GET /api/me` | | the signed-in user |
| `PUT /api/me/birth-date` | `birth_date` | 200 user; 400 under 13; 409 if already set. The date is never returned, only `needs_birth_date` |
| `GET /api/me/two-factor` | | `available` (the server has `TWO_FACTOR_KEY`), `enabled`, `backup_codes_left` |
| `POST /api/me/two-factor/setup` | `password` | 200 `secret` (base32), `uri`, `qr` (PNG data URL); 409 if on; 503 without `TWO_FACTOR_KEY` |
| `POST /api/me/two-factor/confirm` | `code` | 200 `backup_codes`; two-factor is on and other sessions end |
| `POST /api/me/two-factor/backup-codes` | `code` | 200 `backup_codes`, replacing the old ones |
| `POST /api/me/two-factor/disable` | `password`, `code` | 204 |
| `GET /api/chat/token` | | `token`, `name`, `expires_at`; 503 without `CHAT_TOKEN_SECRET` |
| `GET /api/passkeys` | | `passkeys` |
| `POST /api/passkeys/register/begin` | | `challenge_id`, `options` for `navigator.credentials.create` |
| `POST /api/passkeys/register/finish` | `challenge_id`, `credential`, `name` | 201 passkey |
| `DELETE /api/passkeys/{id}` | | 204 |
| `GET /api/moderation/users/{name}` | | ID, name, role and creation time; no email |
| `GET /api/admin/users?offset=N` | | `users`, 100 at a time |
| `PUT /api/admin/users/{id}/role` | `role` | 200 user |
| `GET /api/stream-key` | | `broadcast`, and `created_at` or null if there is no key |
| `POST /api/stream-key` | | 201 `broadcast`, `created_at` and `key`; replaces any old key |
| `POST /api/stage/room` | | 200 `room`, `url`, `token`, `identity`, `expires_at`: the streamer joins their own room; see [Stage](#stage) |
| `POST /api/stage/invites` | `expires_in` (seconds, optional) | 201 `room`, `invite_url`, `expires_at` |
| `DELETE /api/stage/invites` | | 204; every invite link of the streamer stops working |
| `POST /api/stage/join` | `invite`, `name` | 200 as `/api/stage/room`, as a guest; 403 for an unknown, revoked or expired invite; needs no session |
| `GET /api/stage/front-row?broadcast=NAME` | | `live`, `seats`, `free`: whether the stream's room is live and how many seats are free; see [Front row](#front-row) |
| `POST /api/stage/front-row` | `broadcast` | 201 as `/api/stage/room` plus `seat` and `renew_in` (seconds); 404 when the room is not live, 409 when the front row is full or the address already holds 2 of its seats; needs no session |
| `POST /api/stage/front-row/{seat}` | | 204, renews the seat; 404 when it has lapsed |
| `DELETE /api/stage/front-row/{seat}` | | 204, gives the seat back |
| `GET /api/session?broadcast=NAME` | | `broadcast`, `relay_url`, `token`, `expires_at`, `expires_in` (seconds) and `hls_url` if configured; see [Relay sessions](#relay-sessions) |

`credential` is the browser's `PublicKeyCredential.toJSON()`. A user is `id`,
`email`, `name`, `role`, `email_verified` and `created_at`.

## Stream keys

- A stream key is a random 256-bit token, shown once in the reply that makes it.
  Postgres stores only its SHA-256, in `stream_keys`, one row per user.
- A key publishes one broadcast: `<name>.hang`, the owner's display name in
  lower case.
- Making a new key replaces the row in one statement, so the old key fails its
  next check. The key check also reads the role, so a streamer who loses the
  role loses the key at once.
- Keys are not logged; making one is logged with the user ID.

The ingest gateway checks keys, and the Stage mixer gets its join tokens, through
the internal API, which `controld` serves on `INTERNAL_ADDR`. It has no
authentication of its own: bind it where only those services can reach it, and
never route it through the public proxy.

| Method and path | Body | Result |
|---|---|---|
| `POST /internal/ingest/authorize` | `key` | 200 `user_id`, `name`, `broadcast`; 403 for a missing, unknown or replaced key, or a user who is no longer a streamer or admin |
| `POST /internal/stage/compositor` | `room` | 200 `room`, `url`, `token`, `identity`, `expires_at`: a `compositor` token for that room; 400 for a room name that is not a lower-case display name; 503 without LiveKit |
| `GET /healthz` | | 200 |

## Directory and viewer counts

`/directory.html` lists the channels that are live, with approximate viewer
counts, and asks again every 2 s. Neither endpoint needs a session.

A category's page is `/category.html?name=<slug>&tab=<tab>`, where the slug is the one
`GET /api/categories` gives (`just-chatting` for "Just Chatting") and the tab is `live` (the
default, left out of the address; `&sort=recent` lists it newest first), `videos` (past broadcasts from
`GET /api/vods?category=`) or `clips` (a placeholder until clips are listed by category).

A channel's page is `/channel.html?name=<channel>&tab=<tab>`, where the channel is the
broadcast name without `.hang` (`alice` for `alice.hang`) and the tab is `home` (the
default, left out of the address), `videos`, `clips` or `about`. Channel names in the
directory and on the watch page link to it. It uses `/api/directory`, `/api/vods` and
`/api/clips`; follower counts are not served yet, so it shows a dash. The videos tab sorts `&sort=popular`;
the clips tab sorts `&sort=top` and takes `&window=24h`, `7d` or `30d` (recent and all time are the defaults, left out).

| Method and path | Body | Result |
|---|---|---|
| `GET /api/directory` | | `channels`: `name`, `broadcast`, `viewers`, `started_at` (when the directory first saw the stream announced, so a control-plane restart resets it) and the stream's `title`, `category`, `tags`, `language` and `mature` from [Channel info](#channel-info) (empty when unset), most watched first; 503 if the relay or database cannot be asked |
| `GET /api/categories` | | `categories`: the categories with a live channel, most watched first: `name`, `slug` (lower case, spaces and hyphens as one hyphen), `channels` live, `viewers`; 503 if the relay cannot be asked |
| `POST /api/directory/heartbeat` | `viewer` (a random ID of 16 to 64 characters), `broadcast` | 200 `interval_ms`, how long to wait before the next one |
| `GET /api/search?q=&limit=` | | Search; see below. 200 with every list empty for an empty `q`; 429 with `Retry-After` past 20 searches then 4 a second from one client; 503 if the database cannot be asked |

**Search** (`GET /api/search`) answers `{query, suggestions, channels, live, categories, clips}`,
every list always present. Matching ignores case and finds `q` anywhere in a name, with names
that start with it first. `channels` are users with the streamer or admin role
(`name`, `broadcast`, `live`, `viewers`); `live` is the live streams that match, in the
directory's shape; `clips` are the newest clips, whose recording still exists, of a matching
channel or made by a matching viewer (`id`, `broadcast`, `by`, `duration_ms`, `created_at`,
`page`). `categories` are the categories a channel has set or a recording was made under, once each however case, spaces or hyphens differ (`name`, `slug`, and `channels` and `viewers` live in it now, 0 when none). A one-character `q`
answers `suggestions` only, the channel names that start with it, from one small query and
without reading the relay. Each list is cut to `limit` (default 10, at most 25), `suggestions`
to 5, and `q` to 64 characters. If the relay cannot be asked, channels and clips still
answer, with none live.

**Live status** comes from the relay: `controld` reads its HTTP list of announced
broadcasts (`GET /announced` under `DIRECTORY_RELAY_URL`), at most once a second however
many viewers ask. A channel is a user with the streamer or admin role whose
`<name>.hang` is on that list; other broadcasts, such as the test pattern or a
transcoder's ladder, are not listed. The relay is where viewers get the stream,
so its list covers every way of publishing, drops a stream however it ended and
is still right after `controld` restarts. Connect and disconnect notices from the
ingest gateway were not used: WHIP media does not pass through `ingestd`, so it
cannot tell that a WHIP streamer is gone.

A stream appears within about 3 s of going live and goes within about 3 s of
the relay dropping it. When the relay drops it depends on how it stopped
([services/ingest](../services/ingest/README.md#when-a-stream-ends)): at once
for a clean stop, and after about 5 s for a lost SRT streamer or a WHIP streamer
who vanishes without ending the session, so either stays listed for about 9 s.

A relay that needs a token to subscribe takes it in `DIRECTORY_RELAY_URL` as
`?jwt=`. The token must cover every channel, so never put it in a relay URL that
viewers are given. It is not logged.

**Viewer counts** come from the watch page, which sends a heartbeat while it is
not paused ([web/src/heartbeat.ts](../web/src/heartbeat.ts)), every
`VIEWER_HEARTBEAT` (30 s). A viewer counts until two and a half intervals, 75 s,
pass without one: a closed or paused page drops off within that time, and a page
that resumes is counted again within 30 s. The counts are approximate. Anyone can
send heartbeats, so one client address adds at most 200 viewers (set
`TRUST_PROXY` behind a proxy, or all viewers share its address). They are kept in
memory: each instance counts on its own, and a restart starts from zero.

## Player QoE

`POST /api/qoe` takes the batches of quality-of-experience events that players
send ([web/player](../web/player/README.md#qoe)): startup time, rebuffers,
latency, tier, rung and errors. It needs no session, in `control/qoe`:

- A batch must be JSON with the `application/json` media type, at most 32 KiB
  and 100 events, with no unknown fields. Each event is checked against its type:
  known tiers (`stage`, `live`, `fallback`), reasons and error codes, durations of 0 to 1 hour, messages up to
  500 bytes. One bad event refuses the whole batch with 400.
- One client address may send 50 batches at once, then 10 a second, enough for
  about 100 viewers behind it (set `TRUST_PROXY` behind a proxy). Over that it
  answers 429 with `Retry-After`.
- A batch that passes becomes Prometheus metrics (below), is written to
  Postgres and is answered with 204. If Postgres fails, the answer is 503 and the
  player drops the batch.

Each event is a row in `qoe_events`: the receive time, the viewer's own time
(`sent_at`), the session, broadcast, type and tier, and the fields of its type.
`controld qoe-report` ([below](#qoe-report)) sums them up for a window;
[Retention and storage](#retention-and-storage) says how long they are kept.

With `METRICS_ADDR` set, controld serves these at `/metrics`, for the dashboard
in [deploy/monitoring](../deploy/monitoring/README.md). Their labels are tier,
reason, error code and result only: broadcast names and rungs come from clients,
so they are in Postgres only.

| Metric | Labels | Meaning |
|---|---|---|
| `switchtv_qoe_latency_seconds` | `tier` | Histogram of latency readings |
| `switchtv_qoe_startup_seconds` | `tier` | Histogram of startup times |
| `switchtv_qoe_rebuffer_seconds` | `tier` | Histogram of rebuffers |
| `switchtv_qoe_tier_changes_total` | `tier`, `reason` | Starts on a tier and moves between tiers |
| `switchtv_qoe_errors_total` | `tier`, `code`, `fatal` | Player errors |
| `switchtv_qoe_batches_total` | `result` | `stored`, `refused`, `limited` or `failed` |

| Method and path | Body | Result |
|---|---|---|
| `POST /api/qoe` | `session` (32 hex digits), `broadcast`, `events` | 204; 400, 413, 415 or 429 |

### QoE report

`controld qoe-report` prints what players measured, from `qoe_events`, as plain
text: the tier each viewer ended on and why viewers fell back to LL-HLS, then
startup, latency and rebuffering per broadcast and tier. It reads the same
`DATABASE_URL` as the server and, like the other commands, runs the migrations first.

| Flag | Meaning | Default |
|---|---|---|
| `-since` | The window, up to `-to` | `1h` |
| `-from`, `-to` | The window's start and end, RFC 3339 such as `2026-12-11T19:00:00Z` | `-to` now |
| `-broadcast` | One broadcast, such as `alice.hang` | all |
| `-every` | Add a table over time, a row per tier for each interval this long, such as `10m` | none |

A viewer is a player session. A latency reading stands for 5 s of playing, so the
rebuffer ratio is the time spent rebuffering over that time plus the rebuffering.
On Kvant, for the last two hours in 10-minute steps:

```sh
sudo -u switchtv env DATABASE_URL='postgres://switchtv@/switchtv?host=/run/postgresql' \
  /usr/local/lib/switch-tv/bin/controld qoe-report -since 2h -every 10m
```

### Retention and storage

Rows older than `QOE_RETENTION` (14 days by default) are deleted every hour. A
browser sends about one row every 5 s while it plays. Measured on Kvant on
2026-12-05 with synthetic rows, for 100 viewers playing all day on ten streams:

| Figure | Value |
|---|---|
| Rows a day | 1.75 million |
| Table and its two indexes, a day | 290 MB (236 MB and 54 MB), 166 bytes a row |
| Held at the default 14 days | about 4 GB |

Size grows with the average number of concurrent viewers and with the days kept:
1,000 viewers around the clock would hold about 40 GB. This leaves out the
write-ahead log and backups. Postgres reuses the space of deleted rows but does
not give it back to the disk, so a shorter retention does not shrink the files by
itself. Each of the Grafana dashboard's queries, which the
[report](#qoe-report) now runs, took at most 0.1 s over the last hour of that
day and 1.9 s over all of it. The metrics above are kept for as long as
Prometheus keeps them, whatever `QOE_RETENTION` is.

## Relay sessions

The relay accepts only tokens signed with its key ([deploy/relay](../deploy/relay/README.md)).
`GET /api/session?broadcast=NAME` gives a viewer one, in `control/session`:

- The token is an EdDSA JWT in the format `moq auth sign` writes. It may
  subscribe to `NAME` and the paths beneath it, such as its renditions, and
  nothing else. It cannot publish.
- It lasts `RELAY_TOKEN_TTL`, at most 10 minutes. The relay closes a session
  whose token has expired, so the player fetches a new token after three
  quarters of the lifetime and moves to it without stopping the picture
  ([web/player](../web/player/README.md#relay-tokens)).
- Every reply carries a new token with its own random `jti`. Viewers need not
  sign in, and the endpoint does not check that the broadcast is live; `NAME`
  must be one path segment of lower-case letters, digits, `.`, `_` and `-`.
- `hls_url` comes from the `HLS_URL` template. The
  [LL-HLS packager](../services/packager/README.md) serves
  `<origin>/{broadcast}/index.m3u8`.
- Without `RELAY_SIGNING_KEY` the endpoint answers 503.

To run the local stack with tokens, give `make control` and `make dev` the same
key. `make dev` then starts the relay without anonymous access and the watch page
fetches tokens through `/api/session`:

```sh
.tools/bin/moq auth generate --algorithm EdDSA --out .tools/relay-signing.jwk
RELAY_SIGNING_KEY=$PWD/.tools/relay-signing.jwk make control
RELAY_SIGNING_KEY=$PWD/.tools/relay-signing.jwk make dev   # in another terminal
```

## Stage

Stage rooms are LiveKit rooms where a streamer talks with guests in under 300 ms
(spike S7). LiveKit admits only holders of a token signed with its API secret,
and `controld` issues them, in `auth/stage.go` and `internal/livekit`:

- Each streamer or admin has one room, named after them in lower case. LiveKit
  makes it when the first participant joins.
- `POST /api/stage/invites` makes an invite link,
  `<PUBLIC_URL>/stage.html#invite=<token>`. The token is random (256 bits) and
  stored as its SHA-256. The link works for anyone who has it until it expires,
  after an hour by default (5 minutes to 24 hours with `expires_in`), or until
  the streamer revokes their links. A streamer who loses the role loses their
  links too.
- `POST /api/stage/join` turns a valid invite into a guest token. Guests need no
  account; they pick a name with the same rules as display names, and each join
  gets a new identity (`guest-…`). Refusals are 403, and the endpoint has the
  same per-address limit as sign-in.
- Join tokens last 10 minutes, which is how long they may wait before they are
  used. LiveKit renews them while the participant stays, so an invite that
  expires or is revoked stops new guests only; the room's own limit (10
  participants in [deploy/stage](../deploy/stage/README.md)) bounds a leaked link.
- What a token allows depends on its role:

  | Role | Publishes | Seen by others | Issued |
  |---|---|---|---|
  | `streamer` | camera, microphone, screen share, data | yes | to the streamer |
  | `guest` | camera, microphone, data | yes | for an invite |
  | `compositor` | nothing | no | to the [Stage mixer](../services/mixer/README.md), on the internal API |
  | `front_row` | nothing | no | for a front-row seat |

  The role is also the participant attribute `role`, which the stage page shows.
- Without `LIVEKIT_API_KEY` the stage endpoints answer 503. Invites and tokens
  are not logged; making and revoking invites are logged with the user ID.

### Front row

A few viewers of a stream may watch its Stage room directly, as hidden
participants who only subscribe, for the lowest delay; everyone else stays on
MoQ or LL-HLS. `auth/frontrow.go` hands out the seats:

- The room of broadcast `alice.hang` (or of a rendition such as
  `alice.hang/transcode.hang`) is `alice`'s.
- A room is live while someone publishes in it. controld asks LiveKit for its
  rooms (`ListRooms`, on the same host as `LIVEKIT_URL`) at most every 2 s,
  however many players ask. If LiveKit cannot be reached, no room is live.
- Each room has `STAGE_FRONT_ROW_SEATS` seats, 5 by default. A seat is a lease:
  the player renews it every 10 s and gives it back when it leaves; a seat not
  renewed for 30 s, as when a tab closes, comes free. A viewer over the cap gets
  409 and stays on MoQ.
- Seats are kept in controld's memory, like viewer counts, so a restart frees
  them all. Players whose renewals then get 404 leave the room.
- Taking a seat needs no account and has the same per-address limit as sign-in.
  The seat ID is random (128 bits) and only its holder knows it. One address may
  hold at most 2 seats of a room; a third gets 409.
- Front-row viewers count against LiveKit's participant limit for the room (10
  in [deploy/stage](../deploy/stage/README.md)): 5 seats leave room for the
  streamer, the compositor and three guests. Raise both together.

## Past broadcasts

`control/vod` plays back what the [recorder](../services/recorder/README.md)
stored. A channel page's videos tab lists a stream's finished broadcasts (sorted recent or popular, the sort in `&sort=popular`), and
each opens `/vod.html`, which plays it in hls.js (or Safari's own player) and
[replays its chat](../web/chat/README.md#beside-a-recording). None of these
endpoints needs a session.

| Method and path | Result |
|---|---|
| `GET /api/vods?broadcast=NAME[&live=1][&category=NAME]` | `recordings`, newest first: `id`, `started_at` (capture time of the first frame, or null), `duration_ms`, `playlist`, `views` (plays of the finished recording, counted when its multivariant playlist is fetched), `title` and `category` (what the channel said when the list or a play first saw the recording, left out when unset; the live recording is listed while its stream is live); with `live=1`, the recording the stream is making now comes first, with `"live": true`; `category` keeps the recordings under that category, as a name or slug in any case; 503 without a bucket |
| `GET /api/vods[?category=NAME]` | With no `broadcast`: the newest 24 finished recordings of any stream, or only those made under that category (a name or slug, any case), as the stats table knows them (a recording has a row once a list or play saw it), each as above plus `broadcast`; 503 without a bucket |
| `GET /api/vods/{broadcast}/{recording}/index.m3u8` | Multivariant playlist: every video rendition, the source first, with the sound as their audio group |
| `GET /api/vods/{broadcast}/{recording}/{rendition}/index.m3u8` | Media playlist: `EXT-X-PLAYLIST-TYPE:VOD` and `ENDLIST` when finished, `EVENT` and no `ENDLIST` while the recording is in progress |
| `GET /api/vods/{broadcast}/{recording}/{rendition}/{init or segment}` | The object from the bucket, `Range` passed through |

- **Finished** means the source rendition's `index.json` says `ended`, or was
  last written more than 5 minutes ago (the recorder rewrites it every minute
  while it records, so its recorder stopped before the broadcast ended). The
  list offers only finished recordings, plus, on `live=1`, the newest one if
  it is in progress and its newest segment is under 30 s old; it looks at the
  newest 50 of a stream.
- **A recording in progress** is played as it grows, so a player can rewind a
  live stream (#165). Its playlists are `EXT-X-PLAYLIST-TYPE:EVENT`: segments
  are only ever added, and there is no `ENDLIST` until the recording is
  finished, when the same URL answers a VOD playlist. controld reads
  `index.json`, which the recorder rewrites once a minute, then HEADs each
  segment written since and reads its `x-amz-meta-*` values (as `liveIndex`
  does for live clips), and keeps the result for 2 s. After that, a reload
  carries on from the kept index and HEADs only the segments written since.
  However many viewers reload, the bucket sees one HEAD per new segment and
  rendition, plus one that finds nothing, every 2 s. Segments are fetched
  through the same route as a finished recording's, and the newest ones play
  before `index.json` lists them. Playlists carry `Cache-Control: max-age=1`.
  A rendition with no `index.json` yet is found from its folder, so a
  recording plays from its first segment. The newest stored segment ends 1 to
  5 s behind the live picture (`make e2e-record` measured 1.3 s at best, 3.4 s
  at the median, 5.3 s at worst: a 4 s segment and its upload), and the kept
  index adds up to 2 s, so the newest playlisted segment is up to about 7 s
  behind.
- **Playlists** come from each rendition's `index.json`. Each segment carries
  `EXT-X-PROGRAM-DATE-TIME` from its stored capture time, and runs up to the
  start of the next, so a gap a recorder restart left stays in the timeline:
  position plus the first capture time is the capture time of the picture
  everywhere. A player has to skip the missing media in the gap; hls.js's gap
  handling should, but no test plays a recording with a gap. `BANDWIDTH` is the highest segment's bitrate, and `CODECS` and
  `RESOLUTION` come from each rendition's initialization segment. A new
  initialization segment mid-recording gets `EXT-X-DISCONTINUITY`.
- **Segments pass through controld.** It signs its reads of the bucket with
  Signature Version 4 (`internal/s3`), and answers with
  `Cache-Control: public, max-age=31536000, immutable`, since segments never
  change. Proxying was chosen over handing out presigned R2 URLs because the
  bucket has no public domain or CORS rules yet (#127): proxied media stays on
  the page's origin, so it needs no CORS and passes the watch pages'
  cross-origin isolation, no URL expires in the middle of a long recording, and
  the credentials never reach browsers. The cost is that every byte of VOD
  passes through controld. Once the bucket has a public custom domain, the
  media playlists can point their segments at it, and controld serves only the
  playlists; that is not built.
- `index.json` files of finished recordings and parsed initialization segments
  are cached in memory for a day, everything else for 10 s (a live
  recording's index for 2 s, and 5 minutes to carry on from), up to 4,096
  entries. The list endpoint takes 30 requests from a client address at once,
  then one a second.

### Clips

A signed-in viewer can clip the last 30 s of a live stream (the watch page's
**Clip the last 30 s**) or up to 60 s of a finished recording from the position
on screen (`/vod.html`'s **Clip from here**). Each clip gets its own page,
`/clip.html?id=…`, which anyone with the link can open. It plays in hls.js, or
in Safari's own player.

The page shows the channel, who clipped it, the date, the views and the clip's length (and category, when known). It links to the whole broadcast at the clip's start when the recording is still listed: `/?broadcast=…&recording=…&t=<seconds>`, where `t` is the clip's `started_at` minus the recording's, and the watch page starts the recording there. Without the recording, the clip plays and the link is left out.

| Method and path | Body | Result |
|---|---|---|
| `POST /api/clips` | `broadcast`, `duration_ms` (1,000 to 60,000), and `recording` and `start_ms` (position in its playlist); or, for a live stream, no `recording`, `duration_ms` up to 30,000 and optionally `at_ms` | 201 clip; 401 signed out; 409 when a live stream is not being recorded; 429 after 5 clips, then one every 20 s per user |
| `GET /api/clips?channel=&category=&window=&sort=&limit=&offset=` | | `{"clips": [...]}`, each as below; see **Clip lists** |
| `GET /api/clips/{id}` | | `id`, `broadcast`, `recording`, `by` (the viewer's display name), `started_at`, `duration_ms`, `created_at`, `playlist`, `page`, `views`, `category` (when known), `title` (once renamed), `can_rename` (true for the creator within 24 hours); 410 when its recording was deleted. Counts one view |
| `PATCH /api/clips/{id}` | `title` (trimmed; 1 to 100 characters, no control characters) | the clip; 401 signed out; 403 for anyone but the creator, and for the creator more than 24 hours after making the clip; 400 for a bad title |
| `GET /api/clips/{id}/index.m3u8` | | Multivariant playlist, as for a recording |
| `GET /api/clips/{id}/{rendition}/index.m3u8` | | Media playlist of byte ranges of the recording's segments |

- **No media is copied or encoded.** A clip is a row in `clips` (migrations
  in `vod/migrations`) holding, for each rendition, the segments it plays and,
  at each end, a byte range of one segment (`EXT-X-BYTERANGE`). Its playlists
  point at the recording's own segments under `/api/vods`, so a clip costs no
  storage and no encoder, and is ready as soon as it is made. Copying would
  have needed a writable bucket key in controld and a second retention rule.
  The cost is that a clip lives only as long as its recording.
- **Where it cuts.** The recorder writes each segment as one `moof` and
  `mdat` pair per fragment; for the test pattern a video fragment is one 1 s
  group. controld reads the two end segments when the clip is made and cuts at
  fragment boundaries: the source video starts at the last sync sample at or
  before the asked start and ends at the end of the fragment that holds the
  asked end. Every other rendition is then cut to the source's stretch, so all
  tracks start at or before its first frame and end at or after its last. A
  clip can therefore run up to one group longer at each end than asked.
- **Live clips** come from the recording in progress: the stream's newest
  recording, whose newest source segment must be under 30 s old. Its
  `index.json` is rewritten only once a minute, so controld reads the metadata
  of each segment written since, as the recorder does when it restarts. The
  clip ends at `at_ms`, the capture time of the frame on the viewer's screen
  (the watch page sends the player's clock), at most a minute back; controld
  waits up to 15 s for the recorder to store that moment. Without `at_ms`, or a
  recording without a clock, it ends at the newest stored frame.
- **When the recording goes.** Recordings are deleted by the bucket's
  lifecycle rule (#127). A clip checks that its oldest objects, the first
  rendition's initialization segment and first segment, are still there when
  its page is opened, at most once an hour, and controld checks every clip not
  checked for a day, up to 1,000 an hour. A clip whose objects are gone is
  marked `gone_at` and answers 410 ("the broadcast this clip came from has been
  deleted"), which its page shows; its row is deleted 30 days later. A clip
  opened within the hour after its recording went fails to play instead.
- **Clip lists.** `GET /api/clips` needs no session. All parameters are
  optional: `channel` (a broadcast name such as `alice.hang`; repeat it for
  up to 100 channels), `category`
  (exact match on the category stored with the clip), `window` (`24h`, `7d`,
  `30d` or `all`, the default; by `created_at`), `sort` (`recent`, the default,
  or `top`, by `views` then newest), `limit` (1 to 100, default 20) and
  `offset`. A bad value gets 400. Clips whose recording is gone (`gone_at`) or
  that are hidden (`hidden_at` set) are left out. `views` counts requests of
  `GET /api/clips/{id}`. `category` is the category the channel's streamer
  had set in [Channel info](#channel-info) when the clip was made, or null if
  none; changing the category later leaves old clips as they were. `hidden_at`
  is set by clip reports ([Reports](#reports)); a hidden clip is also left out
  of `GET /api/clips/{id}` and its playlists, which answer 404 unless the
  viewer made the clip or is a moderator or admin.
- Clips are deleted with the account that made them. Nothing yet lets a viewer
  delete one clip.

**Not checked:** Safari, as for past broadcasts. Byte-range fMP4 segments are
standard HLS (version 4 and later), but no Safari has played a clip.

controld reads the bucket with the recorder's variables
([services/recorder](../services/recorder/README.md#run)): `RECORD_S3_ENDPOINT`,
`RECORD_S3_BUCKET`, `RECORD_S3_REGION`, `RECORD_PREFIX`, `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY`. It only reads, so give it an R2 API token with
read-only access to the bucket rather than the recorder's.

**Not checked:** playback in Safari, on macOS or iOS. hls.js runs where Media
Source Extensions exist, which includes desktop Safari; only an iPhone without
them uses the native player and `getStartDate()`. The recordings carry H.264 as
`avc3` (parameter sets in the stream), and whether Safari accepts that in
fragmented MP4 HLS is unknown. No request has gone to R2: the tests use Garage.

## Emotes

A channel's emotes are images its streamer uploads, each with a code; chat
shows the image where the code is typed as a word in that channel. `control/emote`
keeps the images in a bucket and their codes in Postgres (`emotes`, one row per
emote). The account page lists, adds and removes them.

| Method and path | Body | Result |
|---|---|---|
| `GET /api/channels/{channel}/emotes` | | `emotes`: `code`, `url`, `width`, `height`, oldest first; 404 for a channel that does not exist; needs no session |
| `POST /api/channels/{channel}/emotes` | `code`, `image` (the file, base64) | 201 emote; 400, 401, 403, 404, 409, 413, 415, 429 or 503 |
| `DELETE /api/channels/{channel}/emotes/{code}` | | 204; 404 for an unknown code |
| `GET /api/emotes/{channel}/{file}` | | The image; needs no session. This is the emote's `url` |

`{channel}` is the streamer's display name in lower case, as in `<channel>.hang`.
A channel exists while its account has the streamer or admin role.

- **Who may change them:** the channel's own streamer, and any admin. Anyone
  else gets 403, and a request without a session 401. Uploads and deletions
  share a limit of 10 at once and then one every 6 s per user.
- **Images** are PNG, GIF (animated too) or WebP, at most 256 KB and 512 by 512
  pixels. controld decides the format from the bytes with Go's
  `image.DecodeConfig` (PNG and GIF from the standard library, WebP from
  `golang.org/x/image/webp`), never from the file name or the type the browser
  sent, and refuses anything else with 415. A file over 256 KB gets 413, and
  larger sides 400. Only the header is decoded, so a file whose header is
  valid but whose pixels are damaged is stored and shows as a broken image.
- **Codes** are 2 to 25 ASCII letters and digits, unique per channel whatever
  their case (`Kappa` and `kappa` cannot both exist; 409). Deleting takes the
  exact code.
- **At most 50** emotes per channel; the 51st gets 409. Uploads to one channel
  take turns under a Postgres advisory lock, so two at once cannot pass 50.
- **Storage:** the image is the object `emotes/<channel>/<code>-<hash>.<ext>`,
  where `<hash>` is the first 16 hex digits of its SHA-256 and `<ext>` is `png`,
  `gif` or `webp` from the decoded format. The object is written before the row
  and deleted if the row cannot be stored; deleting an emote deletes its row,
  then its object. A failed object delete is logged; the object is then
  unreachable, because images are served only while their row exists.
- **Serving:** `GET /api/emotes/…` checks that the emote exists, then sends the
  object with the `Content-Type` found at upload (never the bucket's), and
  `Cache-Control: public, max-age=31536000, immutable`: a new image gets a new
  file name, so a URL never changes what it shows. It also sends
  `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src
  'none'; sandbox`, so an image opened on its own can run nothing.
- Deleting an account deletes its emote rows but leaves their objects in the
  bucket.

The bucket is set with `EMOTE_S3_*` (see [Configuration](#configuration)).
Without `EMOTE_S3_ENDPOINT`, lists still answer and uploads and images answer
503. Do not use the recordings bucket in production: its lifecycle rule deletes
every object after 30 days (#127), and controld's key for it should only read.
On Kvant the emotes are in the private R2 bucket `zaal-emotes`, set in
`/etc/switch-tv/control/emote.env` (root, 600), which `switch-tv-control.service`
loads if it exists and `install.sh` leaves alone. Its key is an R2 token of its
own with Object Read & Write on the account's buckets (the owner's choice), so it
cannot create, delete or list buckets. The e2e stack (`web/e2e/emotes.spec.ts`)
uses its Garage store.

## Channel info

What a streamer says about their stream and channel, in `control/channel`
(Postgres table `channel_info`, one row per channel, made on the first save).
The account page edits it; the watch page shows it in the channel's row and an
About section under the video, offline too, and asks again every minute; the
directory lists the stream's part while the channel is live.

| Method and path | Body | Result |
|---|---|---|
| `GET /api/channels/{channel}/info` | | the info, every field present and empty when unset; 404 for a channel that does not exist; needs no session |
| `PUT /api/channels/{channel}/info` | the info | 200 the info as stored; 400, 401, 403, 404, 415 or 429 |

`{channel}` is as for [emotes](#emotes). Saving replaces every field. The
channel's own streamer and any admin may save, 10 times at once and then once
every 3 s per user. The server trims spaces and checks:

| Field | Rule |
|---|---|
| `title` | up to 140 characters, one line |
| `category` | up to 50 characters, one line; free text for now |
| `tags` | up to 10, each 1 to 25 letters or digits with no spaces; repeats (in any case) are dropped |
| `language` | an ISO 639 code in lower case (`en`), or empty |
| `mature` | `true` when the streamer marks the stream for adults |
| `avatar_url` | an `https://` URL, or empty |
| `about` | up to 1,000 characters, line breaks allowed |
| `links` | up to 5 of `label` (up to 40 characters; the URL when empty) and `url` (`https://` or `http://`) |
| `panels` | up to 10 of `title` (up to 40), `text` (up to 1,000, line breaks allowed), `image_url` (`https://`) and `link_url` (`https://` or `http://`); a panel needs a title, text or an image |

URLs are at most 500 characters and may not carry a user name or password.
Images must be `https://` because the site is, and browsers block plain HTTP
images on it. controld does not fetch or proxy them: the browser loads them
from the streamer's host, without a referrer. Text is shown as plain text,
never as HTML, and links open in a new tab with `rel="noopener noreferrer
nofollow ugc"`.

A clip keeps the category set when it was made ([Clips](#clips)). Not here yet
(#230): a fixed list of categories, the category a recording was made in, and
anything that acts on `mature`.

## Follows

The channels a signed-in viewer follows, in `control/follow` (Postgres table
`follows`, one row per viewer and channel). The web app asks `GET /api/follows`
once for all the Follow buttons on a page (`web/src/follow-store.ts`), never one
request per card. `/following.html` lists the channels: the live ones with their
category and viewers, then the offline ones with `last_live_at`; signed out, it
asks the viewer to sign in. The sidebar lists the same channels, live first, and
shows the live channels from `GET /api/directory` when signed out.
The bell in the top bar lists the live sessions of the followed channels, one
notification for each channel and `started_at`, and counts those the viewer has not
opened. The server stores no notifications: the web app derives them from this list
and keeps which are read in the browser (`web/src/notifications.ts`), so read marks
do not follow the viewer to another device, and a session that ended before the page
was opened is not listed.

| Method and path | Result |
|---|---|
| `GET /api/follows` | 200 `channels`, the viewer's followed channels; 401 |
| `PUT /api/channels/{channel}/follow` | optional body `{"notify": true or false}`; 204, also when already followed; 400 for another body, 401, 403 from another site, 404 for a channel that does not exist, 409 at the limit, 415 for a body that is not JSON, 429 |
| `DELETE /api/channels/{channel}/follow` | 204, also when not followed; 401, 403 from another site, 429 |

`{channel}` is as for [emotes](#emotes): `alice` for `alice.hang`. Unfollowing
takes no body. Following takes none to follow with notifications on; `{"notify": false}`
follows with them off, and sets `notify` on a follow that exists (so `PUT` is also how
the viewer chooses). A `PUT` with no `notify` leaves a follow's choice as it is.

Each of `channels` has `name`, `broadcast`, `live`, `viewers`, `started_at`,
`last_live_at`, `notify` and the stream's `title`, `category`, `tags`, `language` and
`mature`. Live channels come first, the most watched first, then offline ones,
the most recently live first. The list is the whole of it, so a page learns which
of many channels the viewer follows from this one request.

- **Live** is the [directory](#directory-and-viewer-counts)'s shared reading, with
  its `viewers`, `started_at` and stream info; offline channels have 0, null and
  empty values. `started_at` marks a live session, but a restart of controld
  moves it. If the relay cannot be asked, the list still answers, with none live.
- **`last_live_at`** (offline channels only) is when the channel's newest
  recording in `recording_stats` began. A recording gets its row there when a
  list or a play first sees it, which the watch page does for a live stream (see
  [Past broadcasts](#past-broadcasts)). So it is null for a channel with no
  recorder, and can be older than the last stream if nobody has watched or listed
  that one.
- **`notify`** is the viewer's choice, per channel, whether the bell announces
  this channel going live: on for a new follow, kept until unfollowed. The web app
  leaves a channel with `notify` off out of the bell altogether. There is no
  "personalized only" choice (#229).
- **Limits:** 500 follows per account; 30 follows or unfollows at once, then one
  every 2 s, per user, in memory.
- A follow is deleted with either account. A channel that loses the streamer or
  admin role leaves the list and comes back with the role.

## Reports

A signed-in viewer reports a channel or a past broadcast from the "more" menu on
the watch page, or a clip from the "more" menu on its page. `control/report` keeps the reports in Postgres (`reports`, one
row each) and the moderator console lists the open ones: who reported, what, the
reason, the note and when.

| Method and path | Body | Result |
|---|---|---|
| `POST /api/reports` | `target_type`, `target_id`, `reason`, `note` (optional) | 202 `{"status":"received"}`; 400, 401, 404 or 429 |
| `GET /api/reports` | | `reports`: `id`, `reporter`, `target_type`, `target_id`, `reason`, `note`, `created_at`, newest first, at most 200 open ones; 401 or 403 |

- **Targets:** `channel` with the channel's lower-case name, or `broadcast` with
  `<stream>/<recording>`, such as `alice.hang/20260101T120000Z`. or `clip` with the
  clip's id. A channel or a clip must exist (a clip whose recording is gone does
  not); a recording is only checked for its shape. The table keeps a type and an
  id, so another kind of target adds a case in `checkTarget` with no change to
  the table.
- **Hiding clips:** when a clip has open reports from 3 different viewers
  (`HideThreshold`), the report that makes the third sets `clips.hidden_at`.
  The clip leaves every list and its page answers 404, as do its playlists,
  except for the viewer who made it and moderators and admins, who still open
  it. Nothing shows it again yet: reports stay open, and clearing `hidden_at`
  is a manual step until a review action exists. The reporter's answer does not
  change.
- **Reasons:** `spam`, `harassment`, `hate`, `sexual`, `violence`, `self_harm`,
  `other`. The note is at most 500 characters.
- **Answer:** the same 202 whatever becomes of the report, so the page can only
  thank the viewer. A second report of the same target by the same user while
  the first is open is accepted and dropped.
- **Limit:** 5 reports at once and then one every 2 minutes per user, in memory.
- **Migration:** `report/migrations/00001_reports.sql` (clip reports need no new one; `clips.hidden_at` is from `vod/migrations/00002_clip_lists.sql`), run by controld at start
  with its own version table (`report_db_version`), after the account tables.

## Link previews

When a signed-in viewer hovers a link in chat, the web app asks for a preview of the
page. `control/preview` fetches the page and answers with what it says about itself.
The viewer's browser contacts only controld, so a link cannot collect the addresses of
the people who hover it.

| Method and path | Result |
|---|---|
| `GET /api/preview?url=` | 200 `site` (the host, after redirects) and, when the page has them, `title`, `description` and `image` (a JPEG of at most 480 pixels a side, as a data URL); 400 for an address that is not `http` or `https`, 401, 404 when there is no preview, 429 |

**What it may reach.** Viewers choose the address, so it must not become a way into the
network controld runs in (SSRF). `newClient` is the only thing that fetches, and it
checks each connection as the socket connects, with the IP address the name resolved
to. A redirect, or a name that resolves to something else the second time, is therefore
checked like any other. It allows:

- IPv4 only. An IPv6 address may carry a private IPv4 one, or be a LAN machine's own
  global one.
- Public addresses only: nothing in IANA's special-purpose ranges (loopback, private,
  link-local and the rest), where 100.64.0.0/10 is also the tailnet.
- Ports 80 and 443 only, and at most 5 redirects. No proxy, cookies or credentials.

The 404 never says why, so the endpoint cannot be used to probe what controld can reach.
Two things it does not prevent:

- A site that a viewer links to sees the server's outgoing IP address.
- A public address that leads back to this network, such as the router's own, counts as
  public. Anything the router answers there on port 80 or 443 could be read.

**Limits.** Each response is cut off at 1 MB, after decompression, and a page and its
image get 5 seconds together, with 16 fetches at once. An image is decoded and drawn
again, so nothing the site sent reaches a browser; one over 12 megapixels is left out,
and one image is decoded at a time. Each user gets 30 previews at once, then one every
2 seconds. Up to 500 previews are kept in memory for an hour, and a link without one is
not tried again for 5 minutes.

The title, description and image come from the page's Open Graph tags, or else from its
Twitter tags, `<title>` and `<meta name="description">`.

## Configuration

| Variable | Meaning | Default |
|---|---|---|
| `DATABASE_URL` | Postgres connection URL; migrations run at start | required |
| `PUBLIC_URL` | The web app's origin, for email links and passkeys | `http://localhost:5180` |
| `CONTROL_ADDR` | Listen address | `127.0.0.1:4484` |
| `INTERNAL_ADDR` | Listen address of the internal API, for the ingest gateway and the Stage mixer | `127.0.0.1:4485` |
| `DIRECTORY_RELAY_URL` | The relay's HTTP listener, which the directory reads live broadcasts from | `http://127.0.0.1:4480` |
| `VIEWER_HEARTBEAT` | How often players report that they are watching; a Go duration of 1s or more | `30s` |
| `SESSION_TTL` | Session lifetime, a Go duration | `336h` |
| `CHAT_TOKEN_SECRET` | Signs chat tokens; at least 32 bytes, shared with the chat gateways | no chat tokens (`make control` makes one) |
| `TWO_FACTOR_KEY` | Seals authenticator-app secrets: 32 bytes as 64 hex characters, such as `od -An -tx1 -N32 /dev/urandom \| tr -d ' \n'`. Changing it makes enrolled authenticator apps stop working (backup codes still do) | two-factor cannot be turned on |
| `TRUST_PROXY` | Rate-limit by the last `X-Forwarded-For` entry; set only behind a proxy that appends it | `false` |
| `BREVO_API_KEY` | Sends email through Brevo's transactional API | |
| `MAIL_FROM`, `MAIL_FROM_NAME` | Sender; must be verified in Brevo | `info@subcult.tv`, `switch-tv` |
| `BREVO_BASE_URL` | Brevo API root | `https://api.brevo.com/v3` |
| `MAIL_DIR` | Writes emails to files instead; for development | |
| `RELAY_SIGNING_KEY` | The relay's private signing key (`moq auth generate --algorithm EdDSA`), for viewer tokens | |
| `RELAY_URL` | The relay URL handed to viewers | `http://127.0.0.1:4480` |
| `RELAY_TOKEN_TTL` | Viewer token lifetime, a Go duration up to `10m` | `5m` |
| `HLS_URL` | LL-HLS playlist URL, with `{broadcast}` for the broadcast name | |
| `QOE_RETENTION` | How long player QoE events are kept, a Go duration of 1h or more | `336h` |
| `LIVEKIT_URL` | The LiveKit signalling URL handed to browsers, `ws://` or `wss://` | |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | LiveKit's API key and secret (at least 32 bytes), for Stage join tokens | no Stage (`make control` uses the local ones) |
| `STAGE_FRONT_ROW_SEATS` | Front-row seats per stream; 0 turns the front row off | `5` |
| `RECORD_S3_ENDPOINT`, `RECORD_S3_BUCKET`, `RECORD_S3_REGION`, `RECORD_PREFIX`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | The bucket of [past broadcasts](#past-broadcasts), as the recorder's; the region defaults to `auto` | no past broadcasts |
| `EMOTE_S3_ENDPOINT`, `EMOTE_S3_BUCKET`, `EMOTE_S3_REGION`, `EMOTE_S3_ACCESS_KEY_ID`, `EMOTE_S3_SECRET_ACCESS_KEY` | The bucket of [channel emotes](#emotes), which controld reads and writes; the region defaults to `auto` | no emote uploads or images |
| `METRICS_ADDR` | Address that serves Prometheus metrics at `/metrics`, such as `127.0.0.1:9102` | none |

`controld` refuses to start without `BREVO_API_KEY` or `MAIL_DIR`, so a deployment
cannot silently drop email.

## Storage

Postgres, as section 4.8 of the [architecture plan](../docs/architecture-plan.md)
chooses for chat. The schema is in `auth/migrations`, `qoe/migrations`, `vod/migrations`, `emote/migrations`, `channel/migrations` and `follow/migrations`, each
with its own goose version table, applied under a Postgres advisory lock. Tests and `make control` run Postgres 18 through
`github.com/fergusstrange/embedded-postgres` (`internal/pgtest`), which downloads
the binaries from Maven Central on first use, checks their SHA-256 and caches
them in `~/.embedded-postgres-go`. No Docker is needed. `go test ./auth` uses a
free port, or `AUTH_TEST_DB_PORT`.

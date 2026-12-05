# Control plane

The Go module for the control plane and the chat service. The chat service is
described in [deploy/chat](../deploy/chat/README.md). This file covers accounts
and stream keys: `controld` and the `auth` package. The ingest gateway's key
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

Use `streamer` instead of `admin` to try stream keys with `make ingest`.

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
- **Links** put their token in the URL fragment (`/account.html#verify=…`), which
  browsers do not send to servers, so the token stays out of proxy logs.

## Sessions and request safety

- A session is a random 256-bit token in the cookie `__Host-session`: `Secure`,
  `HttpOnly`, `SameSite=Lax`, `Path=/`. Postgres stores only its SHA-256.
- Sessions last 14 days (`SESSION_TTL`) from sign-in and are not extended. Signing
  out deletes the session on the server. Expired sessions, links and passkey
  challenges are pruned hourly.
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
| `/api/me`, `/api/chat/token`, `/api/passkeys…` | any signed-in user |
| `/api/stream-key` | streamer, admin |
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
| `POST /api/auth/sign-up` | `email`, `name`, `password` | 202; sends a link |
| `POST /api/auth/verify-email` | `token` | 200 user, signed in |
| `POST /api/auth/sign-in` | `email`, `password` | 200 user, signed in; 401; 403 if unconfirmed |
| `POST /api/auth/sign-out` | | 204 |
| `POST /api/auth/password-reset` | `email` | 202; sends a link if the account exists |
| `POST /api/auth/password-reset/confirm` | `token`, `password` | 200 user, signed in |
| `POST /api/auth/passkey/begin` | | `challenge_id`, `options` for `navigator.credentials.get` |
| `POST /api/auth/passkey/finish` | `challenge_id`, `credential` | 200 user, signed in |
| `GET /api/me` | | the signed-in user |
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

The ingest gateway checks keys through the internal API, which `controld` serves
on `INTERNAL_ADDR`. It has no authentication of its own: bind it where only
ingest can reach it, and never route it through the public proxy.

| Method and path | Body | Result |
|---|---|---|
| `POST /internal/ingest/authorize` | `key` | 200 `user_id`, `name`, `broadcast`; 403 for a missing, unknown or replaced key, or a user who is no longer a streamer or admin |
| `GET /healthz` | | 200 |

## Configuration

| Variable | Meaning | Default |
|---|---|---|
| `DATABASE_URL` | Postgres connection URL; migrations run at start | required |
| `PUBLIC_URL` | The web app's origin, for email links and passkeys | `http://localhost:5180` |
| `CONTROL_ADDR` | Listen address | `127.0.0.1:4484` |
| `INTERNAL_ADDR` | Listen address of the internal API, for the ingest gateway | `127.0.0.1:4485` |
| `SESSION_TTL` | Session lifetime, a Go duration | `336h` |
| `CHAT_TOKEN_SECRET` | Signs chat tokens; at least 32 bytes, shared with the chat gateways | no chat tokens (`make control` makes one) |
| `TRUST_PROXY` | Rate-limit by the last `X-Forwarded-For` entry; set only behind a proxy that appends it | `false` |
| `BREVO_API_KEY` | Sends email through Brevo's transactional API | |
| `MAIL_FROM`, `MAIL_FROM_NAME` | Sender; must be verified in Brevo | `info@subcult.tv`, `switch-tv` |
| `BREVO_BASE_URL` | Brevo API root | `https://api.brevo.com/v3` |
| `MAIL_DIR` | Writes emails to files instead; for development | |

`controld` refuses to start without `BREVO_API_KEY` or `MAIL_DIR`, so a deployment
cannot silently drop email.

## Storage

Postgres, as section 4.8 of the [architecture plan](../docs/architecture-plan.md)
chooses for chat. The schema is in `auth/migrations` and is applied with goose
under a Postgres advisory lock. Tests and `make control` run Postgres 18 through
`github.com/fergusstrange/embedded-postgres` (`internal/pgtest`), which downloads
the binaries from Maven Central on first use, checks their SHA-256 and caches
them in `~/.embedded-postgres-go`. No Docker is needed. `go test ./auth` uses a
free port, or `AUTH_TEST_DB_PORT`.

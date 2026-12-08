// Package auth is the control plane's accounts: sign-up with email
// verification, sign-in with a password or a passkey, password reset, server-side
// sessions, and the roles that gate the moderator and admin endpoints.
//
// Passwords and the tokens in sessions and emailed links are never logged.
// Only SHA-256 hashes of tokens are stored.
package auth

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net/url"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/internal/chattoken"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

// Role is what a user may do. Each user has exactly one.
type Role string

const (
	Viewer    Role = "viewer"
	Streamer  Role = "streamer"
	Moderator Role = "moderator"
	Admin     Role = "admin"
)

func (r Role) valid() bool {
	switch r {
	case Viewer, Streamer, Moderator, Admin:
		return true
	}
	return false
}

const (
	// DefaultSessionTTL is how long a sign-in lasts when Config.SessionTTL is zero.
	DefaultSessionTTL = 14 * 24 * time.Hour
	// CookieName is the session cookie. The __Host- prefix makes browsers
	// require Secure and Path=/ and refuse a Domain attribute.
	CookieName = "__Host-session"

	verifyTTL    = 24 * time.Hour
	resetTTL     = time.Hour
	challengeTTL = 5 * time.Minute
)

// Config configures the service.
type Config struct {
	// PublicURL is the web app's origin, such as https://switch.subcult.tv.
	// Emailed links open its /account.html, and passkeys are bound to its host
	// name. Browsers refuse passkeys on an IP address, so use localhost locally.
	PublicURL string
	// SessionTTL is how long a sign-in lasts; DefaultSessionTTL if zero.
	SessionTTL time.Duration
	// TrustProxy takes the client address for rate limits from the last
	// X-Forwarded-For entry. Set it only behind a proxy that appends one.
	TrustProxy bool
	Mailer     Mailer
	// ChatTokenSecret signs the tokens that connect a signed-in user to chat.
	// The chat gateways hold the same secret. Without it there are no tokens.
	ChatTokenSecret []byte
	// Stage is the LiveKit server for Stage rooms. Without it the stage
	// endpoints answer 503.
	Stage StageConfig
	// TwoFactorKey (TwoFactorKeyBytes long) seals authenticator-app secrets in
	// the database. Without it two-factor cannot be turned on, and accounts that
	// already have it can sign in only with a backup code.
	TwoFactorKey []byte
}

// Service serves the account endpoints.
type Service struct {
	db        *pgxpool.Pool
	cfg       Config
	publicURL *url.URL
	webauthn  *webauthn.WebAuthn
	hasher    *hasher
	// dummyHash is checked when no account matches, so a wrong email costs as
	// much time as a wrong password.
	dummyHash string

	// Rate limits, by client address and by email address.
	perIP     *ratelimit.Limiter
	signInFor *ratelimit.Limiter
	mailTo    *ratelimit.Limiter
	nameCheck *ratelimit.Limiter
	renameBy  *ratelimit.Limiter
	// codeFor limits two-factor code attempts per account.
	codeFor *ratelimit.Limiter

	frontRow *frontRow
}

// New returns a service on a migrated database.
func New(db *pgxpool.Pool, cfg Config) (*Service, error) {
	public, err := url.Parse(cfg.PublicURL)
	if err != nil || (public.Scheme != "https" && public.Scheme != "http") || public.Host == "" {
		return nil, fmt.Errorf("public URL %q: need http(s)://host[:port]", cfg.PublicURL)
	}
	if cfg.Mailer == nil {
		return nil, errors.New("no mailer")
	}
	if n := len(cfg.ChatTokenSecret); n > 0 && n < chattoken.MinSecretBytes {
		return nil, fmt.Errorf("chat token secret: %d bytes, need at least %d", n, chattoken.MinSecretBytes)
	}
	if n := len(cfg.TwoFactorKey); n > 0 && n != TwoFactorKeyBytes {
		return nil, fmt.Errorf("two-factor key: %d bytes, need %d", n, TwoFactorKeyBytes)
	}
	if err := cfg.Stage.check(); err != nil {
		return nil, err
	}
	cfg.SessionTTL = cmp.Or(cfg.SessionTTL, DefaultSessionTTL)
	origin := public.Scheme + "://" + public.Host
	wa, err := webauthn.New(&webauthn.Config{
		RPID:          public.Hostname(),
		RPDisplayName: "switch-tv",
		RPOrigins:     []string{origin},
		Timeouts: webauthn.TimeoutsConfig{
			Login:        webauthn.TimeoutConfig{Enforce: true, Timeout: challengeTTL},
			Registration: webauthn.TimeoutConfig{Enforce: true, Timeout: challengeTTL},
		},
	})
	if err != nil {
		return nil, err
	}
	h := newHasher()
	return &Service{
		db:        db,
		cfg:       cfg,
		publicURL: &url.URL{Scheme: public.Scheme, Host: public.Host},
		webauthn:  wa,
		hasher:    h,
		dummyHash: h.hash(rand.Text()),
		perIP:     ratelimit.New(2*time.Second, 30),
		signInFor: ratelimit.New(3*time.Minute, 5),
		mailTo:    ratelimit.New(10*time.Minute, 3),
		nameCheck: ratelimit.New(time.Second, 20),
		renameBy:  ratelimit.New(time.Hour, 3),
		codeFor:   ratelimit.New(2*time.Minute, 5),
		frontRow:  newFrontRow(cfg.Stage),
	}, nil
}

// User is an account as its owner and admins see it.
type User struct {
	ID            string    `json:"id"`
	Email         string    `json:"email"`
	Name          string    `json:"name"`
	Role          Role      `json:"role"`
	EmailVerified bool      `json:"email_verified"`
	CreatedAt     time.Time `json:"created_at"`
	// True until the owner gives a date of birth. The date itself is never returned.
	NeedsBirthDate bool `json:"needs_birth_date"`

	passwordHash string
}

const userColumns = "id, email, name, role, email_verified_at IS NOT NULL, created_at, birth_date IS NULL, password_hash"

func scanUser(row pgx.Row) (*User, error) {
	var u User
	err := row.Scan(&u.ID, &u.Email, &u.Name, &u.Role, &u.EmailVerified, &u.CreatedAt, &u.NeedsBirthDate, &u.passwordHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNotFound
	}
	return &u, err
}

var errNotFound = errors.New("not found")

func (s *Service) userByEmail(ctx context.Context, email string) (*User, error) {
	return scanUser(s.db.QueryRow(ctx, "SELECT "+userColumns+" FROM users WHERE lower(email) = lower($1)", email))
}

// userByLogin finds an account by email address or, when the text has no "@"
// (names never do), by name. Both match without regard to case.
func (s *Service) userByLogin(ctx context.Context, login string) (*User, error) {
	if strings.Contains(login, "@") {
		return s.userByEmail(ctx, login)
	}
	return scanUser(s.db.QueryRow(ctx, "SELECT "+userColumns+" FROM users WHERE lower(name) = lower($1)", login))
}

func (s *Service) userByID(ctx context.Context, id string) (*User, error) {
	return scanUser(s.db.QueryRow(ctx, "SELECT "+userColumns+" FROM users WHERE id = $1", id))
}

// newToken returns a random token and the hash that is stored in its place.
func newToken() (string, []byte) {
	raw := make([]byte, 32)
	_, _ = rand.Read(raw)
	token := base64.RawURLEncoding.EncodeToString(raw)
	return token, hashToken(token)
}

func hashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

// sendLink emails the user a single-use link to the account page that
// verifies the address or resets the password. A new link replaces older ones.
func (s *Service) sendLink(ctx context.Context, u *User, purpose string) error {
	return s.sendLinkTo(ctx, u, purpose, "")
}

// sendLinkTo is sendLink for a purpose that may go to another address. For
// "email" the link goes to newEmail, which replaces the account's address when
// the link is opened.
func (s *Service) sendLinkTo(ctx context.Context, u *User, purpose, newEmail string) error {
	ttl, subject, text := verifyTTL, "Confirm your switch-tv email address",
		"Open this link to confirm your email address and sign in to switch-tv:"
	to := u.Email
	switch purpose {
	case "reset":
		ttl, subject, text = resetTTL, "Reset your switch-tv password",
			"Open this link to choose a new switch-tv password:"
	case "email":
		subject, text = "Confirm your new switch-tv email address",
			"Open this link to make this your switch-tv email address:"
		to = newEmail
	}
	token, hash := newToken()
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "DELETE FROM email_tokens WHERE user_id = $1 AND purpose = $2", u.ID, purpose); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at, new_email) VALUES ($1, $2, $3, $4, nullif($5, ''))",
			hash, u.ID, purpose, time.Now().Add(ttl), newEmail)
		return err
	})
	if err != nil {
		return err
	}
	link := s.publicURL.String() + "/account.html#" + purpose + "=" + token
	return s.cfg.Mailer.Send(ctx, Message{
		To:      to,
		Subject: subject,
		Text: fmt.Sprintf("Hello %s,\n\n%s\n\n%s\n\nThe link works once and expires in %s. If you did not ask for it, ignore this email.",
			u.Name, text, link, humanDuration(ttl)),
	})
}

func (s *Service) sendNotice(ctx context.Context, u *User) error {
	return s.cfg.Mailer.Send(ctx, Message{
		To:      u.Email,
		Subject: "You already have a switch-tv account",
		Text: fmt.Sprintf("Hello %s,\n\nSomeone tried to sign up for switch-tv with this email address, which already has an account. "+
			"If it was you, sign in, or reset your password from the sign-in page:\n\n%s\n\nOtherwise you can ignore this email.",
			u.Name, s.publicURL.String()+"/account.html"),
	})
}

func humanDuration(d time.Duration) string {
	if d >= time.Hour && d%time.Hour == 0 {
		if h := int(d / time.Hour); h != 1 {
			return fmt.Sprintf("%d hours", h)
		}
		return "1 hour"
	}
	return d.String()
}

// consumeLink deletes an emailed token and returns its user, or errNotFound
// if the token is unknown, used or expired.
func (s *Service) consumeLink(ctx context.Context, token, purpose string) (string, error) {
	var userID string
	err := s.db.QueryRow(ctx,
		"DELETE FROM email_tokens WHERE token_hash = $1 AND purpose = $2 AND expires_at > now() RETURNING user_id",
		hashToken(token), purpose).Scan(&userID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNotFound
	}
	return userID, err
}

// PruneExpired deletes expired sessions, links, passkey and two-factor
// challenges and stage invites.
func (s *Service) PruneExpired(ctx context.Context) error {
	for _, table := range []string{"sessions", "email_tokens", "webauthn_challenges", "stage_invites", "two_factor_challenges"} {
		if _, err := s.db.Exec(ctx, "DELETE FROM "+table+" WHERE expires_at <= now()"); err != nil {
			return fmt.Errorf("prune %s: %w", table, err)
		}
	}
	return nil
}

// SetRole gives the account with this email address a role. It is how the
// first admin is made; after that admins use the admin endpoints.
func SetRole(ctx context.Context, db *pgxpool.Pool, email string, role Role) error {
	if !role.valid() {
		return fmt.Errorf("unknown role %q", role)
	}
	tag, err := db.Exec(ctx, "UPDATE users SET role = $2 WHERE lower(email) = lower($1)", email, role)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return errors.New("no account has that email address")
	}
	log.Printf("auth: role of an account set to %s from the command line", role)
	return nil
}

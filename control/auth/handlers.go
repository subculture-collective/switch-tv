package auth

import (
	"encoding/json"
	"errors"
	"log"
	"mime"
	"net"
	"net/http"
	"net/mail"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/subculture-collective/zaal/control/health"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

const (
	maxBodyBytes      = 64 << 10
	minPasswordRunes  = 12
	maxPasswordRunes  = 128
	maxEmailBytes     = 254
	adminUsersPerPage = 100
)

// Display names appear in chat, so they are limited to characters that cannot
// imitate one another.
var namePattern = regexp.MustCompile(`^[A-Za-z0-9_]{3,25}$`)

// Handler serves the account API under /api and a health check. Requests that
// change state from another site are refused by CrossOriginProtection, so the
// web app must be served from the same origin, for example through a proxy.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", health.Handler)

	mux.HandleFunc("POST /api/auth/sign-up", s.signUp)
	mux.HandleFunc("GET /api/auth/name-available", s.nameAvailable)
	mux.HandleFunc("POST /api/auth/verify-email", s.verifyEmail)
	mux.HandleFunc("POST /api/auth/sign-in", s.signIn)
	mux.HandleFunc("POST /api/auth/sign-out", s.signOut)
	mux.HandleFunc("POST /api/auth/password-reset", s.requestReset)
	mux.HandleFunc("POST /api/auth/password-reset/confirm", s.confirmReset)
	mux.HandleFunc("POST /api/auth/sign-in/two-factor", s.signInSecondFactor)
	mux.HandleFunc("POST /api/auth/passkey/begin", s.passkeySignInBegin)
	mux.HandleFunc("POST /api/auth/passkey/finish", s.passkeySignInFinish)

	signedIn := s.require()
	mux.Handle("GET /api/me", signedIn(s.me))
	mux.Handle("PUT /api/me/name", signedIn(s.changeName))
	mux.Handle("PUT /api/me/password", signedIn(s.changePassword))
	mux.Handle("POST /api/me/email", signedIn(s.requestEmailChange))
	mux.Handle("POST /api/me/email/confirm", signedIn(s.confirmEmailChange))
	mux.Handle("PUT /api/me/birth-date", signedIn(s.setBirthDate))
	mux.Handle("GET /api/me/sessions", signedIn(s.listSessions))
	mux.Handle("DELETE /api/me/sessions", signedIn(s.endOthers))
	mux.Handle("DELETE /api/me/sessions/{id}", signedIn(s.endSession))
	mux.Handle("GET /api/me/two-factor", signedIn(s.twoFactorStatus))
	mux.Handle("POST /api/me/two-factor/setup", signedIn(s.setupTwoFactor))
	mux.Handle("POST /api/me/two-factor/confirm", signedIn(s.confirmTwoFactor))
	mux.Handle("POST /api/me/two-factor/backup-codes", signedIn(s.newBackupCodesFor))
	mux.Handle("POST /api/me/two-factor/disable", signedIn(s.disableTwoFactor))
	mux.Handle("GET /api/chat/token", signedIn(s.chatToken))
	mux.Handle("GET /api/passkeys", signedIn(s.listPasskeys))
	mux.Handle("POST /api/passkeys/register/begin", signedIn(s.passkeyRegisterBegin))
	mux.Handle("POST /api/passkeys/register/finish", signedIn(s.passkeyRegisterFinish))
	mux.Handle("DELETE /api/passkeys/{id}", signedIn(s.deletePasskey))

	streamer := s.require(Streamer, Admin)
	mux.Handle("GET /api/stream-key", streamer(s.getStreamKey))
	mux.Handle("POST /api/stream-key", streamer(s.newStreamKey))
	mux.Handle("POST /api/stage/room", streamer(s.openStage))
	mux.Handle("POST /api/stage/invites", streamer(s.newStageInvite))
	mux.Handle("DELETE /api/stage/invites", streamer(s.revokeStageInvites))
	mux.HandleFunc("POST /api/stage/join", s.joinStage)
	mux.HandleFunc("GET /api/stage/front-row", s.frontRowState)
	mux.HandleFunc("POST /api/stage/front-row", s.takeFrontRowSeat)
	mux.HandleFunc("POST /api/stage/front-row/{seat}", s.renewFrontRowSeat)
	mux.HandleFunc("DELETE /api/stage/front-row/{seat}", s.releaseFrontRowSeat)

	mux.Handle("GET /api/moderation/users/{name}", s.require(Moderator, Admin)(s.lookupUser))
	mux.Handle("GET /api/admin/users", s.require(Admin)(s.listUsers))
	mux.Handle("PUT /api/admin/users/{id}/role", s.require(Admin)(s.setRole))

	return http.NewCrossOriginProtection().Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	}))
}

type credentials struct {
	Email    string `json:"email"`
	Password string `json:"password"`
	Name     string `json:"name"`
	// BirthDate is YYYY-MM-DD; sign-up requires it.
	BirthDate string `json:"birth_date"`
}

func (s *Service) signUp(w http.ResponseWriter, r *http.Request) {
	var req credentials
	if !decode(w, r, &req) || !s.allowIP(w, r) {
		return
	}
	email, ok := checkEmail(w, req.Email)
	if !ok || !checkPassword(w, req.Password) {
		return
	}
	if !namePattern.MatchString(req.Name) {
		writeError(w, http.StatusBadRequest, "name needs 3 to 25 letters, digits or underscores")
		return
	}
	birthDate, ok := checkBirthDate(w, req.BirthDate)
	if !ok || !s.allow(w, s.mailTo, strings.ToLower(email)) {
		return
	}
	ctx := r.Context()
	// Hashed before the lookup, so a known address answers as slowly as a new one.
	hash := s.hasher.hash(req.Password)

	existing, err := s.userByEmail(ctx, email)
	switch {
	case err == nil && existing.EmailVerified:
		err = s.sendNotice(ctx, existing)
	case err == nil:
		// Signing up again before verifying sends a fresh link.
		err = s.sendLink(ctx, existing, "verify")
	case errors.Is(err, errNotFound):
		var u *User
		u, err = scanUser(s.db.QueryRow(ctx,
			"INSERT INTO users (email, name, password_hash, birth_date) VALUES ($1, $2, $3, $4) RETURNING "+userColumns,
			email, req.Name, hash, birthDate))
		switch constraint(err) {
		case "users_name_key":
			writeError(w, http.StatusConflict, "that name is taken")
			return
		case "users_email_key":
			// Someone signed up with the same address a moment ago.
			err = nil
		case "":
			if err == nil {
				err = s.sendLink(ctx, u, "verify")
			}
		}
	}
	if err != nil {
		s.internal(w, "sign up", err)
		return
	}
	// The same answer whether or not the address had an account.
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "check your email"})
}

// nameAvailable says whether a name is free to sign up with. Names are public, so this reveals
// nothing beyond what a profile page does; it says nothing about email addresses.
func (s *Service) nameAvailable(w http.ResponseWriter, r *http.Request) {
	if !s.allow(w, s.nameCheck, s.clientIP(r)) {
		return
	}
	name := r.URL.Query().Get("name")
	if !namePattern.MatchString(name) {
		writeError(w, http.StatusBadRequest, "name needs 3 to 25 letters, digits or underscores")
		return
	}
	var taken bool
	if err := s.db.QueryRow(r.Context(), "SELECT EXISTS (SELECT 1 FROM users WHERE lower(name) = lower($1))", name).Scan(&taken); err != nil {
		s.internal(w, "name available", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"available": !taken})
}

func (s *Service) verifyEmail(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
	}
	if !decode(w, r, &req) || !s.allowIP(w, r) {
		return
	}
	ctx := r.Context()
	userID, err := s.consumeLink(ctx, req.Token, "verify")
	if errors.Is(err, errNotFound) {
		writeError(w, http.StatusBadRequest, "the link is invalid, used or expired")
		return
	}
	if err == nil {
		_, err = s.db.Exec(ctx, "UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1", userID)
	}
	if err != nil {
		s.internal(w, "verify email", err)
		return
	}
	s.signInOrChallenge(w, r, userID)
}

func (s *Service) signIn(w http.ResponseWriter, r *http.Request) {
	var req credentials
	if !decode(w, r, &req) || !s.allowIP(w, r) || !s.allow(w, s.signInFor, strings.ToLower(strings.TrimSpace(req.Email))) {
		return
	}
	ctx := r.Context()
	u, err := s.userByLogin(ctx, strings.TrimSpace(req.Email))
	if errors.Is(err, errNotFound) {
		_, _ = s.hasher.verify(req.Password, s.dummyHash)
		writeError(w, http.StatusUnauthorized, "wrong email, username or password")
		return
	}
	if err != nil {
		s.internal(w, "sign in", err)
		return
	}
	match, err := s.hasher.verify(req.Password, u.passwordHash)
	if err != nil {
		s.internal(w, "check password", err)
		return
	}
	if !match {
		writeError(w, http.StatusUnauthorized, "wrong email, username or password")
		return
	}
	if !u.EmailVerified {
		// Only someone who knows the password learns that the address is unverified.
		if ok, _ := s.mailTo.Allow(strings.ToLower(u.Email), time.Now()); ok {
			if err := s.sendLink(ctx, u, "verify"); err != nil {
				s.internal(w, "resend verification", err)
				return
			}
		}
		writeError(w, http.StatusForbidden, "confirm your email address first; we sent you a new link")
		return
	}
	s.signInOrChallenge(w, r, u.ID)
}

func (s *Service) signOut(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(CookieName); err == nil {
		if _, err := s.db.Exec(r.Context(), "DELETE FROM sessions WHERE token_hash = $1", hashToken(cookie.Value)); err != nil {
			s.internal(w, "sign out", err)
			return
		}
	}
	clearSessionCookie(w)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) requestReset(w http.ResponseWriter, r *http.Request) {
	var req credentials
	if !decode(w, r, &req) || !s.allowIP(w, r) {
		return
	}
	email, ok := checkEmail(w, req.Email)
	if !ok || !s.allow(w, s.mailTo, strings.ToLower(email)) {
		return
	}
	ctx := r.Context()
	u, err := s.userByEmail(ctx, email)
	if err == nil {
		err = s.sendLink(ctx, u, "reset")
	}
	if err != nil && !errors.Is(err, errNotFound) {
		s.internal(w, "request password reset", err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "check your email"})
}

func (s *Service) confirmReset(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if !decode(w, r, &req) || !s.allowIP(w, r) || !checkPassword(w, req.Password) {
		return
	}
	ctx := r.Context()
	userID, err := s.consumeLink(ctx, req.Token, "reset")
	if errors.Is(err, errNotFound) {
		writeError(w, http.StatusBadRequest, "the link is invalid, used or expired")
		return
	}
	if err == nil {
		hash := s.hasher.hash(req.Password)
		// The link proved the address, and every other session ends, as do
		// two-factor challenges won with the old password.
		err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "UPDATE users SET password_hash = $2, email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1",
				userID, hash); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "DELETE FROM two_factor_challenges WHERE user_id = $1", userID); err != nil {
				return err
			}
			return endOtherSessions(ctx, tx, userID, nil)
		})
	}
	if err != nil {
		s.internal(w, "reset password", err)
		return
	}
	// A reset proves the email address, not the second factor, so two-factor
	// stays on and a code is still needed.
	s.signInOrChallenge(w, r, userID)
}

func (s *Service) me(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, UserFrom(r.Context()))
}

const minAge = 13

// checkBirthDate parses a YYYY-MM-DD date of birth and answers 400 when it is missing,
// not a past date, or makes the person younger than minAge.
func checkBirthDate(w http.ResponseWriter, value string) (time.Time, bool) {
	born, err := time.Parse(time.DateOnly, value)
	now := time.Now().UTC()
	if err != nil || born.After(now) || born.Year() < 1900 {
		writeError(w, http.StatusBadRequest, "enter your date of birth as a real date")
		return born, false
	}
	if born.AddDate(minAge, 0, 0).After(now) {
		writeError(w, http.StatusBadRequest, "you must be 13 or older to make an account")
		return born, false
	}
	return born, true
}

// setBirthDate records the date of birth of an account made before it was asked. It is
// set once; the date is never returned.
func (s *Service) setBirthDate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		BirthDate string `json:"birth_date"`
	}
	if !decode(w, r, &req) {
		return
	}
	born, ok := checkBirthDate(w, req.BirthDate)
	if !ok {
		return
	}
	u := UserFrom(r.Context())
	tag, err := s.db.Exec(r.Context(), "UPDATE users SET birth_date = $2 WHERE id = $1 AND birth_date IS NULL", u.ID, born)
	if err != nil {
		s.internal(w, "set birth date", err)
		return
	}
	if tag.RowsAffected() == 0 {
		writeError(w, http.StatusConflict, "the date of birth is already set")
		return
	}
	updated := *u
	updated.NeedsBirthDate = false
	writeJSON(w, http.StatusOK, updated)
}

// PublicUser is what moderators see of an account.
type PublicUser struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Role      Role      `json:"role"`
	CreatedAt time.Time `json:"created_at"`
}

func (s *Service) lookupUser(w http.ResponseWriter, r *http.Request) {
	var u PublicUser
	err := s.db.QueryRow(r.Context(), "SELECT id, name, role, created_at FROM users WHERE lower(name) = lower($1)",
		r.PathValue("name")).Scan(&u.ID, &u.Name, &u.Role, &u.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "no such user")
		return
	}
	if err != nil {
		s.internal(w, "look up user", err)
		return
	}
	writeJSON(w, http.StatusOK, u)
}

func (s *Service) listUsers(w http.ResponseWriter, r *http.Request) {
	offset, err := strconv.Atoi(r.URL.Query().Get("offset"))
	if r.URL.Query().Has("offset") && (err != nil || offset < 0) {
		writeError(w, http.StatusBadRequest, "offset must be a whole number")
		return
	}
	rows, err := s.db.Query(r.Context(), "SELECT "+userColumns+" FROM users ORDER BY created_at, id LIMIT $1 OFFSET $2",
		adminUsersPerPage, offset)
	if err != nil {
		s.internal(w, "list users", err)
		return
	}
	users := []*User{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			rows.Close()
			s.internal(w, "list users", err)
			return
		}
		users = append(users, u)
	}
	if err := rows.Err(); err != nil {
		s.internal(w, "list users", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"users": users})
}

func (s *Service) setRole(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Role Role `json:"role"`
	}
	if !decode(w, r, &req) {
		return
	}
	if !req.Role.valid() {
		writeError(w, http.StatusBadRequest, "role must be viewer, streamer, moderator or admin")
		return
	}
	admin := UserFrom(r.Context())
	id := r.PathValue("id")
	if id == admin.ID {
		// Keeps at least one admin.
		writeError(w, http.StatusBadRequest, "you cannot change your own role")
		return
	}
	if _, err := uuid.Parse(id); err != nil {
		writeError(w, http.StatusNotFound, "no such user")
		return
	}
	u, err := scanUser(s.db.QueryRow(r.Context(), "UPDATE users SET role = $2 WHERE id = $1 RETURNING "+userColumns, id, req.Role))
	if errors.Is(err, errNotFound) {
		writeError(w, http.StatusNotFound, "no such user")
		return
	}
	if err != nil {
		s.internal(w, "set role", err)
		return
	}
	log.Printf("auth: admin %s set the role of user %s to %s", admin.ID, u.ID, u.Role)
	writeJSON(w, http.StatusOK, u)
}

// signInAs starts a session and answers with the user.
func (s *Service) signInAs(w http.ResponseWriter, r *http.Request, userID string) {
	u, err := s.userByID(r.Context(), userID)
	if err == nil {
		err = s.startSession(r.Context(), w, r, userID)
	}
	if err != nil {
		s.internal(w, "start session", err)
		return
	}
	writeJSON(w, http.StatusOK, u)
}

// allowIP applies the per-client limit shared by the unauthenticated endpoints.
func (s *Service) allowIP(w http.ResponseWriter, r *http.Request) bool {
	return s.allow(w, s.perIP, s.clientIP(r))
}

func (s *Service) allow(w http.ResponseWriter, l *ratelimit.Limiter, key string) bool {
	ok, wait := l.Allow(key, time.Now())
	if !ok {
		w.Header().Set("Retry-After", strconv.Itoa(int(wait/time.Second)+1))
		writeError(w, http.StatusTooManyRequests, "too many attempts; try again later")
	}
	return ok
}

func (s *Service) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if values := r.Header.Values("X-Forwarded-For"); len(values) > 0 {
			hops := strings.Split(values[len(values)-1], ",")
			if last := strings.TrimSpace(hops[len(hops)-1]); last != "" {
				return last
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func checkEmail(w http.ResponseWriter, value string) (string, bool) {
	email := strings.TrimSpace(value)
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Name != "" || addr.Address != email || len(email) > maxEmailBytes {
		writeError(w, http.StatusBadRequest, "enter an email address such as name@example.com")
		return "", false
	}
	return email, true
}

func checkPassword(w http.ResponseWriter, password string) bool {
	n := utf8.RuneCountInString(password)
	if n < minPasswordRunes || n > maxPasswordRunes {
		writeError(w, http.StatusBadRequest, "password needs 12 to 128 characters")
		return false
	}
	return true
}

// constraint names the unique constraint err violated, or "" for none.
func constraint(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return pgErr.ConstraintName
	}
	return ""
}

// decode reads a JSON body. Requiring the JSON media type also keeps plain
// HTML forms on other sites from posting here.
func decode(w http.ResponseWriter, r *http.Request, into any) bool {
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		writeError(w, http.StatusUnsupportedMediaType, "send application/json")
		return false
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes)).Decode(into); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Printf("auth: write reply: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

// internal logs an unexpected error, which never holds a password or token,
// and answers 500.
func (s *Service) internal(w http.ResponseWriter, what string, err error) {
	log.Printf("auth: %s: %v", what, err)
	writeError(w, http.StatusInternalServerError, "something went wrong; try again")
}

package auth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Profile changes for the signed-in user. Each one that proves who is asking
// takes the current password, and wrong attempts count against the same limit
// as sign-in. They have no per-address limit: the user is known, and the
// password check, the rename limit and the mail limit are per user.

// checkCurrentPassword answers 429 or 403 and returns false unless password is
// the user's.
func (s *Service) checkCurrentPassword(w http.ResponseWriter, u *User, password string) bool {
	if !s.allow(w, s.signInFor, "user:"+u.ID) {
		return false
	}
	match, err := s.hasher.verify(password, u.passwordHash)
	if err != nil {
		s.internal(w, "check password", err)
		return false
	}
	if !match {
		writeError(w, http.StatusForbidden, "wrong current password")
		return false
	}
	return true
}

func (s *Service) changeName(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &req) {
		return
	}
	u := UserFrom(r.Context())
	if !namePattern.MatchString(req.Name) {
		writeError(w, http.StatusBadRequest, "name needs 3 to 25 letters, digits or underscores")
		return
	}
	if u.Role == Streamer || u.Role == Admin {
		// A streamer's channel, stream key and recordings are named after the account.
		writeError(w, http.StatusForbidden, "streamers and admins cannot rename their account")
		return
	}
	if req.Name == u.Name {
		writeJSON(w, http.StatusOK, u)
		return
	}
	if !s.allow(w, s.renameBy, u.ID) {
		return
	}
	updated, err := scanUser(s.db.QueryRow(r.Context(), "UPDATE users SET name = $2 WHERE id = $1 RETURNING "+userColumns, u.ID, req.Name))
	if constraint(err) == "users_name_key" {
		writeError(w, http.StatusConflict, "that name is taken")
		return
	}
	if err != nil {
		s.internal(w, "change name", err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Service) changePassword(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Current  string `json:"current_password"`
		Password string `json:"password"`
	}
	if !decode(w, r, &req) {
		return
	}
	u := UserFrom(r.Context())
	if !checkPassword(w, req.Password) || !s.checkCurrentPassword(w, u, req.Current) {
		return
	}
	hash := s.hasher.hash(req.Password)
	var keep []byte
	if cookie, err := r.Cookie(CookieName); err == nil {
		keep = hashToken(cookie.Value)
	}
	ctx := r.Context()
	// Every other session ends, as it does when a reset link sets the password.
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "UPDATE users SET password_hash = $2 WHERE id = $1", u.ID, hash); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", u.ID, keep)
		return err
	})
	if err != nil {
		s.internal(w, "change password", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// requestEmailChange emails a link to the new address. The account keeps its
// old address until the link is opened. The answer is the same whether or not
// another account already has the address.
func (s *Service) requestEmailChange(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if !decode(w, r, &req) {
		return
	}
	email, ok := checkEmail(w, req.Email)
	if !ok {
		return
	}
	u := UserFrom(r.Context())
	if !s.checkCurrentPassword(w, u, req.Password) || !s.allow(w, s.mailTo, strings.ToLower(email)) || !s.allow(w, s.mailTo, "user:"+u.ID) {
		return
	}
	ctx := r.Context()
	other, err := s.userByEmail(ctx, email)
	switch {
	case err == nil && other.ID == u.ID:
		// Already this account's address; there is nothing to confirm.
	case err == nil:
		err = s.sendTakenNotice(ctx, other)
	case errors.Is(err, errNotFound):
		err = s.sendLinkTo(ctx, u, "email", email)
	}
	if err != nil {
		s.internal(w, "request email change", err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "check your email"})
}

func (s *Service) sendTakenNotice(ctx context.Context, u *User) error {
	return s.cfg.Mailer.Send(ctx, Message{
		To:      u.Email,
		Subject: "Someone asked to use your switch-tv email address",
		Text: fmt.Sprintf("Hello %s,\n\nSomeone signed in to another switch-tv account asked to change its email address to this one, "+
			"which already belongs to your account. Nothing changed. If it was you, you can ignore this email.", u.Name),
	})
}

// confirmEmailChange applies a link made by requestEmailChange. Only the user
// who asked can use it, so a link opened in another browser does nothing there.
func (s *Service) confirmEmailChange(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
	}
	if !decode(w, r, &req) {
		return
	}
	u := UserFrom(r.Context())
	ctx := r.Context()
	var updated *User
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var newEmail string
		err := tx.QueryRow(ctx,
			"DELETE FROM email_tokens WHERE token_hash = $1 AND purpose = 'email' AND user_id = $2 AND expires_at > now() AND new_email IS NOT NULL RETURNING new_email",
			hashToken(req.Token), u.ID).Scan(&newEmail)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		updated, err = scanUser(tx.QueryRow(ctx,
			"UPDATE users SET email = $2, email_verified_at = now() WHERE id = $1 RETURNING "+userColumns, u.ID, newEmail))
		return err
	})
	if errors.Is(err, errNotFound) || constraint(err) == "users_email_key" {
		// An address taken since the request looks the same as a bad link.
		writeError(w, http.StatusBadRequest, "the link is invalid, used or expired")
		return
	}
	if err != nil {
		s.internal(w, "confirm email change", err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

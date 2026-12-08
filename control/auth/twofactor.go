package auth

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"rsc.io/qr"
)

// Two-factor sign-in with an authenticator app (TOTP) and single-use backup
// codes. The TOTP secret is stored sealed with Config.TwoFactorKey; without a
// key, two-factor cannot be turned on. Backup codes are stored as hashes.
// Codes and secrets are never logged.
//
// When two-factor is on, a correct password (or a password reset link) gets a
// short-lived challenge instead of a session, and only a code turns the
// challenge into a session. Passkey sign-in skips the code: a passkey is
// already a possession factor.

// maxChallengeAttempts is how many wrong codes one challenge takes before it is
// deleted and the password is needed again.
const maxChallengeAttempts = 3

var errWrongCode = errors.New("wrong code")

// TwoFactorStatus is what the account page shows.
type TwoFactorStatus struct {
	// Available is false when the server has no TWO_FACTOR_KEY.
	Available       bool `json:"available"`
	Enabled         bool `json:"enabled"`
	BackupCodesLeft int  `json:"backup_codes_left"`
}

func (s *Service) twoFactorOn(ctx context.Context, userID string) (bool, error) {
	var on bool
	err := s.db.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM two_factor WHERE user_id = $1 AND enabled_at IS NOT NULL)", userID).Scan(&on)
	return on, err
}

func (s *Service) twoFactorStatus(w http.ResponseWriter, r *http.Request) {
	u := UserFrom(r.Context())
	st := TwoFactorStatus{Available: len(s.cfg.TwoFactorKey) == TwoFactorKeyBytes}
	err := s.db.QueryRow(r.Context(),
		"SELECT EXISTS (SELECT 1 FROM two_factor WHERE user_id = $1 AND enabled_at IS NOT NULL), "+
			"(SELECT count(*) FROM two_factor_backup_codes WHERE user_id = $1)", u.ID).Scan(&st.Enabled, &st.BackupCodesLeft)
	if err != nil {
		s.internal(w, "two-factor status", err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

// signInOrChallenge signs the user in, or, when two-factor is on, answers 202
// with a challenge that a code turns into a session.
func (s *Service) signInOrChallenge(w http.ResponseWriter, r *http.Request, userID string) {
	ctx := r.Context()
	on, err := s.twoFactorOn(ctx, userID)
	if err != nil {
		s.internal(w, "read two-factor", err)
		return
	}
	if !on {
		s.signInAs(w, r, userID)
		return
	}
	token, hash := newToken()
	if _, err := s.db.Exec(ctx, "INSERT INTO two_factor_challenges (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
		hash, userID, time.Now().Add(challengeTTL)); err != nil {
		s.internal(w, "start two-factor challenge", err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"two_factor_required": true, "challenge": token})
}

// signInSecondFactor finishes a password sign-in with an authenticator or
// backup code.
func (s *Service) signInSecondFactor(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Challenge string `json:"challenge"`
		Code      string `json:"code"`
	}
	if !decode(w, r, &req) || !s.allowIP(w, r) {
		return
	}
	ctx := r.Context()
	hash := hashToken(req.Challenge)
	var userID string
	err := s.db.QueryRow(ctx, "SELECT user_id FROM two_factor_challenges WHERE token_hash = $1 AND expires_at > now()", hash).Scan(&userID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusBadRequest, "the sign-in expired; enter your password again")
		return
	}
	if err != nil {
		s.internal(w, "read two-factor challenge", err)
		return
	}
	if !s.allow(w, s.codeFor, userID) {
		return
	}
	err = s.checkSecondFactor(ctx, userID, req.Code)
	if errors.Is(err, errWrongCode) {
		if _, err := s.db.Exec(ctx, "DELETE FROM two_factor_challenges WHERE token_hash = $1 AND attempts + 1 >= $2", hash, maxChallengeAttempts); err != nil {
			s.internal(w, "count two-factor attempt", err)
			return
		}
		if _, err := s.db.Exec(ctx, "UPDATE two_factor_challenges SET attempts = attempts + 1 WHERE token_hash = $1", hash); err != nil {
			s.internal(w, "count two-factor attempt", err)
			return
		}
		writeError(w, http.StatusUnauthorized, "wrong code")
		return
	}
	if !s.codeError(w, err) {
		return
	}
	// The challenge works once.
	tag, err := s.db.Exec(ctx, "DELETE FROM two_factor_challenges WHERE token_hash = $1 AND expires_at > now()", hash)
	if err != nil {
		s.internal(w, "end two-factor challenge", err)
		return
	}
	if tag.RowsAffected() == 0 {
		writeError(w, http.StatusBadRequest, "the sign-in expired; enter your password again")
		return
	}
	s.signInAs(w, r, userID)
}

// codeError answers for an error from checkSecondFactor other than a wrong
// code and returns false, or returns true for no error.
func (s *Service) codeError(w http.ResponseWriter, err error) bool {
	switch {
	case err == nil:
		return true
	case errors.Is(err, errWrongCode):
		writeError(w, http.StatusForbidden, "wrong code")
	case errors.Is(err, errNoTwoFactorKey):
		writeError(w, http.StatusServiceUnavailable, "authenticator codes cannot be checked right now; use a backup code")
	default:
		s.internal(w, "check two-factor code", err)
	}
	return false
}

// checkSecondFactor accepts a current authenticator code or an unused backup
// code of a user with two-factor on, and uses it up. Otherwise it returns
// errWrongCode.
func (s *Service) checkSecondFactor(ctx context.Context, userID, code string) error {
	code = normalizeCode(code)
	if isTOTPCode(code) {
		return s.useTOTP(ctx, userID, code, true)
	}
	tag, err := s.db.Exec(ctx,
		"DELETE FROM two_factor_backup_codes WHERE user_id = $1 AND code_hash = $2 "+
			"AND EXISTS (SELECT 1 FROM two_factor WHERE user_id = $1 AND enabled_at IS NOT NULL)",
		userID, backupCodeHash(userID, code))
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return errWrongCode
	}
	return nil
}

// useTOTP checks an authenticator code against the user's secret, enabled or
// waiting for confirmation, and records its time step so it cannot be used
// again.
func (s *Service) useTOTP(ctx context.Context, userID, code string, enabled bool) error {
	var sealed []byte
	var lastStep int64
	err := s.db.QueryRow(ctx, "SELECT secret, last_step FROM two_factor WHERE user_id = $1 AND (enabled_at IS NOT NULL) = $2",
		userID, enabled).Scan(&sealed, &lastStep)
	if errors.Is(err, pgx.ErrNoRows) {
		return errWrongCode
	}
	if err != nil {
		return err
	}
	secret, err := openSecret(s.cfg.TwoFactorKey, userID, sealed)
	if errors.Is(err, errNoTwoFactorKey) {
		return err
	}
	if err != nil {
		// A changed key, or a secret sealed for another user.
		return fmt.Errorf("open two-factor secret: %w", err)
	}
	step, ok := totpStep(secret, code, time.Now(), lastStep)
	if !ok {
		return errWrongCode
	}
	// Only one request can move last_step to this step; a replay finds it taken.
	tag, err := s.db.Exec(ctx, "UPDATE two_factor SET last_step = $2 WHERE user_id = $1 AND last_step < $2", userID, step)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return errWrongCode
	}
	return nil
}

// setupTwoFactor starts enrolment: it makes a new secret, which is not used for
// sign-in until confirmTwoFactor sees a code from it. It needs the current
// password, so a stolen session cannot lock the owner out.
func (s *Service) setupTwoFactor(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Password string `json:"password"`
	}
	if !decode(w, r, &req) {
		return
	}
	if len(s.cfg.TwoFactorKey) != TwoFactorKeyBytes {
		writeError(w, http.StatusServiceUnavailable, "two-factor is not set up on this server")
		return
	}
	u := UserFrom(r.Context())
	if !s.checkCurrentPassword(w, u, req.Password) {
		return
	}
	secret := make([]byte, totpSecretBytes)
	_, _ = rand.Read(secret)
	sealed, err := sealSecret(s.cfg.TwoFactorKey, u.ID, secret)
	if err != nil {
		s.internal(w, "seal two-factor secret", err)
		return
	}
	// A pending secret is replaced; an enabled one is not.
	tag, err := s.db.Exec(r.Context(),
		"INSERT INTO two_factor (user_id, secret) VALUES ($1, $2) "+
			"ON CONFLICT (user_id) DO UPDATE SET secret = excluded.secret, last_step = 0, created_at = now() WHERE two_factor.enabled_at IS NULL",
		u.ID, sealed)
	if err != nil {
		s.internal(w, "save two-factor secret", err)
		return
	}
	if tag.RowsAffected() == 0 {
		writeError(w, http.StatusConflict, "two-factor is already on")
		return
	}
	uri := totpURI(secret, u.Name)
	code, err := qr.Encode(uri, qr.M)
	if err != nil {
		s.internal(w, "draw QR code", err)
		return
	}
	code.Scale = 6
	writeJSON(w, http.StatusOK, map[string]string{
		"secret": b32.EncodeToString(secret),
		"uri":    uri,
		"qr":     "data:image/png;base64," + base64.StdEncoding.EncodeToString(code.PNG()),
	})
}

// confirmTwoFactor turns two-factor on once the user enters a code from the
// new secret, and answers with the backup codes, which are shown only now.
// Every other session ends.
func (s *Service) confirmTwoFactor(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Code string `json:"code"`
	}
	if !decode(w, r, &req) {
		return
	}
	u := UserFrom(r.Context())
	if !s.allow(w, s.codeFor, u.ID) {
		return
	}
	ctx := r.Context()
	code := normalizeCode(req.Code)
	if !isTOTPCode(code) {
		writeError(w, http.StatusBadRequest, "enter the 6-digit code from your authenticator app")
		return
	}
	if !s.codeError(w, s.useTOTP(ctx, u.ID, code, false)) {
		return
	}
	var codes []string
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "UPDATE two_factor SET enabled_at = now() WHERE user_id = $1 AND enabled_at IS NULL", u.ID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errWrongCode
		}
		if codes, err = replaceBackupCodes(ctx, tx, u.ID); err != nil {
			return err
		}
		return endOtherSessions(ctx, tx, u.ID, currentHash(r))
	})
	if !s.codeError(w, err) {
		return
	}
	log.Printf("auth: user %s turned on two-factor", u.ID)
	writeJSON(w, http.StatusOK, map[string]any{"backup_codes": codes})
}

// replaceBackupCodes deletes the user's backup codes and stores hashes of new
// ones, which it returns.
func replaceBackupCodes(ctx context.Context, tx pgx.Tx, userID string) ([]string, error) {
	if _, err := tx.Exec(ctx, "DELETE FROM two_factor_backup_codes WHERE user_id = $1", userID); err != nil {
		return nil, err
	}
	codes := newBackupCodes()
	for _, c := range codes {
		if _, err := tx.Exec(ctx, "INSERT INTO two_factor_backup_codes (user_id, code_hash) VALUES ($1, $2)",
			userID, backupCodeHash(userID, normalizeCode(c))); err != nil {
			return nil, err
		}
	}
	return codes, nil
}

// newBackupCodesFor replaces the backup codes after a current code.
func (s *Service) newBackupCodesFor(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Code string `json:"code"`
	}
	if !decode(w, r, &req) {
		return
	}
	u := UserFrom(r.Context())
	if !s.allow(w, s.codeFor, u.ID) || !s.codeError(w, s.checkSecondFactor(r.Context(), u.ID, req.Code)) {
		return
	}
	var codes []string
	err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) (err error) {
		codes, err = replaceBackupCodes(r.Context(), tx, u.ID)
		return err
	})
	if err != nil {
		s.internal(w, "new backup codes", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"backup_codes": codes})
}

// disableTwoFactor turns two-factor off. It needs the password and a current
// authenticator or backup code.
func (s *Service) disableTwoFactor(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Password string `json:"password"`
		Code     string `json:"code"`
	}
	if !decode(w, r, &req) {
		return
	}
	u := UserFrom(r.Context())
	if !s.checkCurrentPassword(w, u, req.Password) || !s.allow(w, s.codeFor, u.ID) ||
		!s.codeError(w, s.checkSecondFactor(r.Context(), u.ID, req.Code)) {
		return
	}
	if err := removeTwoFactor(r.Context(), s.db, u.ID); err != nil {
		s.internal(w, "turn off two-factor", err)
		return
	}
	log.Printf("auth: user %s turned off two-factor", u.ID)
	w.WriteHeader(http.StatusNoContent)
}

func removeTwoFactor(ctx context.Context, db *pgxpool.Pool, userID string) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		for _, table := range []string{"two_factor_challenges", "two_factor_backup_codes", "two_factor"} {
			if _, err := tx.Exec(ctx, "DELETE FROM "+table+" WHERE user_id = $1", userID); err != nil {
				return err
			}
		}
		return nil
	})
}

// DisableTwoFactor turns off two-factor for the account with this email
// address. It is the recovery path for someone who lost both the app and the
// backup codes, run by an operator after checking who is asking.
func DisableTwoFactor(ctx context.Context, db *pgxpool.Pool, email string) error {
	var userID string
	err := db.QueryRow(ctx, "SELECT id FROM users WHERE lower(email) = lower($1)", email).Scan(&userID)
	if errors.Is(err, pgx.ErrNoRows) {
		return errors.New("no account has that email address")
	}
	if err == nil {
		err = removeTwoFactor(ctx, db, userID)
	}
	if err != nil {
		return err
	}
	log.Printf("auth: two-factor of user %s turned off from the command line", userID)
	return nil
}

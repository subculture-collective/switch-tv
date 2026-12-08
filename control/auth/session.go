package auth

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

// startSession signs the user in on this response.
func (s *Service) startSession(ctx context.Context, w http.ResponseWriter, r *http.Request, userID string) error {
	token, hash := newToken()
	expires := time.Now().Add(s.cfg.SessionTTL)
	if _, err := s.db.Exec(ctx, "INSERT INTO sessions (token_hash, user_id, expires_at, device) VALUES ($1, $2, $3, $4)",
		hash, userID, expires, deviceLabel(r.UserAgent())); err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    token,
		Path:     "/",
		Expires:  expires,
		MaxAge:   int(s.cfg.SessionTTL / time.Second),
		Secure:   true,
		HttpOnly: true,
		// Lax keeps the session when a user follows a link to the site. Requests
		// that change state are also checked by CrossOriginProtection.
		SameSite: http.SameSiteLaxMode,
	})
	return nil
}

func clearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name: CookieName, Value: "", Path: "/", MaxAge: -1,
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	})
}

// SessionUser returns the user signed in on the request, or nil if there is
// none or the session has expired.
func (s *Service) SessionUser(r *http.Request) (*User, error) {
	cookie, err := r.Cookie(CookieName)
	if err != nil {
		return nil, nil
	}
	// The CTE refreshes last_used_at only when it is stale, so a busy session is not a write
	// per request.
	u, err := scanUser(s.db.QueryRow(r.Context(),
		"WITH touched AS (UPDATE sessions SET last_used_at = now() WHERE token_hash = $1 AND expires_at > now() AND last_used_at < now() - $2::interval) "+
			"SELECT "+prefixed("u.", userColumns)+" FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()",
		hashToken(cookie.Value), lastUsedGranularity))
	if errors.Is(err, errNotFound) {
		return nil, nil
	}
	return u, err
}

// lastUsedGranularity is how stale last_used_at may get before a request refreshes it.
const lastUsedGranularity = "5 minutes"

// endOtherSessions ends every session of the user except the one whose token hash is keep.
// Pass a nil keep to end them all.
func endOtherSessions(ctx context.Context, db interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}, userID string, keep []byte) error {
	_, err := db.Exec(ctx, "DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2", userID, keep)
	return err
}

// prefixed qualifies the columns in userColumns with a table alias.
func prefixed(alias, columns string) string {
	return alias + strings.ReplaceAll(columns, ", ", ", "+alias)
}

type userKey struct{}

// UserFrom returns the user that require put in the request context.
func UserFrom(ctx context.Context) *User {
	u, _ := ctx.Value(userKey{}).(*User)
	return u
}

// require lets a request through only for a signed-in user with one of the
// roles; with no roles, any signed-in user. Otherwise it answers 401 when no
// one is signed in and 403 when the role is wrong.
func (s *Service) require(roles ...Role) func(http.HandlerFunc) http.Handler {
	return func(next http.HandlerFunc) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			u, err := s.SessionUser(r)
			switch {
			case err != nil:
				s.internal(w, "read session", err)
			case u == nil:
				writeError(w, http.StatusUnauthorized, "sign in first")
			case len(roles) > 0 && !slices.Contains(roles, u.Role):
				writeError(w, http.StatusForbidden, "your role does not allow this")
			default:
				next(w, r.WithContext(context.WithValue(r.Context(), userKey{}, u)))
			}
		})
	}
}

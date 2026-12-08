package auth

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// SessionInfo is one sign-in as the account page lists it. ID is opaque: it is not the
// session token or its hash.
type SessionInfo struct {
	ID         string    `json:"id"`
	Device     string    `json:"device"`
	CreatedAt  time.Time `json:"created_at"`
	LastUsedAt time.Time `json:"last_used_at"`
	Current    bool      `json:"current"`
}

// currentHash returns the hash of the request's session token, or nil without a cookie.
func currentHash(r *http.Request) []byte {
	if cookie, err := r.Cookie(CookieName); err == nil {
		return hashToken(cookie.Value)
	}
	return nil
}

func (s *Service) listSessions(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.Query(r.Context(),
		"SELECT id, device, created_at, last_used_at, token_hash = $2 FROM sessions WHERE user_id = $1 AND expires_at > now() ORDER BY last_used_at DESC",
		UserFrom(r.Context()).ID, currentHash(r))
	if err != nil {
		s.internal(w, "list sessions", err)
		return
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (SessionInfo, error) {
		var info SessionInfo
		err := row.Scan(&info.ID, &info.Device, &info.CreatedAt, &info.LastUsedAt, &info.Current)
		return info, err
	})
	if err != nil {
		s.internal(w, "list sessions", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": list})
}

// endSession signs out one other session. The current one is ended by signing out.
func (s *Service) endSession(w http.ResponseWriter, r *http.Request) {
	id, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, "no such session")
		return
	}
	userID := UserFrom(r.Context()).ID
	var current bool
	err = s.db.QueryRow(r.Context(), "SELECT token_hash = $3 FROM sessions WHERE id = $1 AND user_id = $2 AND expires_at > now()",
		id, userID, currentHash(r)).Scan(&current)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, http.StatusNotFound, "no such session")
		return
	case err != nil:
		s.internal(w, "end session", err)
		return
	case current:
		writeError(w, http.StatusConflict, "this is the session you are using; sign out instead")
		return
	}
	if _, err := s.db.Exec(r.Context(), "DELETE FROM sessions WHERE id = $1 AND user_id = $2", id, userID); err != nil {
		s.internal(w, "end session", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// endOthers signs out every session except the current one.
func (s *Service) endOthers(w http.ResponseWriter, r *http.Request) {
	keep := currentHash(r)
	if keep == nil {
		writeError(w, http.StatusUnauthorized, "sign in first")
		return
	}
	if err := endOtherSessions(r.Context(), s.db, UserFrom(r.Context()).ID, keep); err != nil {
		s.internal(w, "end other sessions", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// deviceLabel reduces a User-Agent to a browser and system such as "Firefox on Linux". Only
// this label is stored, never the header.
func deviceLabel(userAgent string) string {
	browser := firstMatch(userAgent, [][2]string{
		{"Edg/", "Edge"}, {"EdgA/", "Edge"}, {"EdgiOS/", "Edge"}, {"OPR/", "Opera"},
		{"SamsungBrowser/", "Samsung Internet"}, {"Firefox/", "Firefox"}, {"FxiOS/", "Firefox"},
		{"Chrome/", "Chrome"}, {"CriOS/", "Chrome"}, {"Safari/", "Safari"},
	})
	system := firstMatch(userAgent, [][2]string{
		{"Windows", "Windows"}, {"Android", "Android"}, {"iPhone", "iOS"}, {"iPad", "iOS"},
		{"Mac OS X", "macOS"}, {"CrOS", "ChromeOS"}, {"Linux", "Linux"},
	})
	switch {
	case browser == "" && system == "":
		return "Unknown device"
	case browser == "":
		return "Browser on " + system
	case system == "":
		return browser
	}
	return browser + " on " + system
}

func firstMatch(s string, pairs [][2]string) string {
	for _, p := range pairs {
		if strings.Contains(s, p[0]) {
			return p[1]
		}
	}
	return ""
}

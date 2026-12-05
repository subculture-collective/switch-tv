package auth

import (
	"context"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/subculture-collective/switch-tv/control/health"
)

// Stream keys let a streamer go live on their channel. A key is a random
// 256-bit token, shown once when it is made; Postgres stores only its SHA-256.
// Each user has at most one, and making a new one replaces the old in the same
// statement, so the old key stops working at once. Keys are never logged.

// Broadcast is the MoQ broadcast a user streams to: their name in lower case,
// since names are unique regardless of case.
func Broadcast(name string) string {
	return strings.ToLower(name) + ".hang"
}

type streamKeyInfo struct {
	Broadcast string `json:"broadcast"`
	// Nil until the user makes a key.
	CreatedAt *time.Time `json:"created_at"`
	// Only in the reply that made the key.
	Key string `json:"key,omitempty"`
}

func (s *Service) getStreamKey(w http.ResponseWriter, r *http.Request) {
	u := UserFrom(r.Context())
	info := streamKeyInfo{Broadcast: Broadcast(u.Name)}
	var created time.Time
	err := s.db.QueryRow(r.Context(), "SELECT created_at FROM stream_keys WHERE user_id = $1", u.ID).Scan(&created)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		s.internal(w, "read stream key", err)
		return
	default:
		info.CreatedAt = &created
	}
	writeJSON(w, http.StatusOK, info)
}

// newStreamKey makes the user's first key or replaces the current one.
func (s *Service) newStreamKey(w http.ResponseWriter, r *http.Request) {
	u := UserFrom(r.Context())
	key, hash := newToken()
	var created time.Time
	err := s.db.QueryRow(r.Context(), `
		INSERT INTO stream_keys (user_id, key_hash) VALUES ($1, $2)
		ON CONFLICT (user_id) DO UPDATE SET key_hash = excluded.key_hash, created_at = now()
		RETURNING created_at`, u.ID, hash).Scan(&created)
	if err != nil {
		s.internal(w, "make stream key", err)
		return
	}
	log.Printf("auth: user %s made a new stream key", u.ID)
	writeJSON(w, http.StatusCreated, streamKeyInfo{Broadcast: Broadcast(u.Name), CreatedAt: &created, Key: key})
}

// IngestGrant is what the ingest gateway learns from a valid stream key.
type IngestGrant struct {
	UserID string `json:"user_id"`
	Name   string `json:"name"`
	// The only broadcast the key may publish.
	Broadcast string `json:"broadcast"`
}

// errNoStreamKey means the key is unknown, replaced, or belongs to a user
// whose role no longer allows streaming.
var errNoStreamKey = errors.New("unknown stream key")

// AuthorizeIngest returns what a stream key may publish. The role is read
// with the key, so taking the streamer role away stops the key at once too.
func (s *Service) AuthorizeIngest(ctx context.Context, key string) (*IngestGrant, error) {
	if key == "" {
		return nil, errNoStreamKey
	}
	var g IngestGrant
	err := s.db.QueryRow(ctx, `
		SELECT u.id, u.name FROM stream_keys k JOIN users u ON u.id = k.user_id
		WHERE k.key_hash = $1 AND u.role IN ('streamer', 'admin')`, hashToken(key)).Scan(&g.UserID, &g.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNoStreamKey
	}
	if err != nil {
		return nil, err
	}
	g.Broadcast = Broadcast(g.Name)
	return &g, nil
}

// InternalHandler serves the endpoints other services call, such as the
// ingest gateway's key check. It has no authentication of its own, so serve it
// on an address that only those services can reach, never through the public
// proxy.
func (s *Service) InternalHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", health.Handler)
	mux.HandleFunc("POST /internal/ingest/authorize", s.authorizeIngest)
	mux.HandleFunc("POST /internal/stage/compositor", s.compositorToken)
	return mux
}

func (s *Service) authorizeIngest(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key string `json:"key"`
	}
	if !decode(w, r, &req) {
		return
	}
	grant, err := s.AuthorizeIngest(r.Context(), req.Key)
	switch {
	case errors.Is(err, errNoStreamKey):
		writeError(w, http.StatusForbidden, err.Error())
	case err != nil:
		s.internal(w, "check stream key", err)
	default:
		writeJSON(w, http.StatusOK, grant)
	}
}

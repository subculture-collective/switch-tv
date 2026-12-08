// Package report takes viewers' reports of a channel, a past broadcast or a clip and
// shows the open ones to moderators. See control/README.md.
package report

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"math"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"github.com/pressly/goose/v3/lock"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
	"github.com/subculture-collective/zaal/control/session"
)

const (
	// Target types. Another one adds a constant and a case in checkTarget; the
	// table needs no change.
	TargetChannel   = "channel"
	TargetBroadcast = "broadcast"
	TargetClip      = "clip"

	// HideThreshold is how many viewers must have an open report of a clip for
	// it to be hidden until moderators have reviewed it.
	HideThreshold = 3

	// MaxNote is the longest note, in characters; ListLimit how many open
	// reports the list shows.
	MaxNote   = 500
	ListLimit = 200
)

// Reasons is what a report may give as its reason, in the order the page lists them.
var Reasons = []string{"spam", "harassment", "hate", "sexual", "violence", "self_harm", "other"}

var (
	channelPattern   = regexp.MustCompile(`^[a-z0-9_]{3,25}$`)
	recordingPattern = regexp.MustCompile(`^[0-9]{8}T[0-9]{6}(\.[0-9]{1,9})?Z$`)
	clipPattern      = regexp.MustCompile(`^[A-Za-z0-9_-]{12}$`)
)

//go:embed migrations/*.sql
var migrations embed.FS

// Migrate brings the report table up to date. It has its own version table and
// refers to the account tables, so it runs after auth.Migrate.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	files, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return err
	}
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return err
	}
	store, err := database.NewStore(database.DialectPostgres, "report_db_version")
	if err != nil {
		return err
	}
	db := stdlib.OpenDBFromPool(pool)
	defer func() { _ = db.Close() }()
	provider, err := goose.NewProvider("", db, files, goose.WithStore(store), goose.WithSessionLocker(locker))
	if err != nil {
		return err
	}
	if _, err := provider.Up(ctx); err != nil {
		return fmt.Errorf("migrate report: %w", err)
	}
	return nil
}

// Handler serves the report endpoints.
type Handler struct {
	db *pgxpool.Pool
	// user returns the user signed in on the request, or nil.
	user  func(*http.Request) (*auth.User, error)
	limit *ratelimit.Limiter
	now   func() time.Time
}

// New keeps reports in db.
func New(db *pgxpool.Pool, user func(*http.Request) (*auth.User, error)) *Handler {
	return &Handler{
		db:   db,
		user: user,
		// Five reports at once, then one every 2 minutes, per user.
		limit: ratelimit.New(2*time.Minute, 5),
		now:   time.Now,
	}
}

// Routes adds the endpoints to mux.
func (h *Handler) Routes(mux *http.ServeMux) {
	// Sending a report changes state, so it refuses requests from other sites.
	protect := http.NewCrossOriginProtection()
	mux.Handle("POST /api/reports", protect.Handler(http.HandlerFunc(h.create)))
	mux.HandleFunc("GET /api/reports", h.list)
}

type httpError struct {
	status  int
	message string
}

func (e *httpError) Error() string { return e.message }

func (h *Handler) fail(w http.ResponseWriter, err error) {
	if e, ok := errors.AsType[*httpError](err); ok {
		writeJSON(w, e.status, map[string]string{"error": e.message})
		return
	}
	log.Printf("report: %v", err)
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "something went wrong; try again"})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

type request struct {
	TargetType string `json:"target_type"`
	TargetID   string `json:"target_id"`
	Reason     string `json:"reason"`
	Note       string `json:"note"`
}

// checkTarget decides whether the request names a thing that can be reported,
// and returns its id as stored.
func (h *Handler) checkTarget(ctx context.Context, req request) (string, error) {
	switch req.TargetType {
	case TargetChannel:
		name := strings.ToLower(req.TargetID)
		if !channelPattern.MatchString(name) {
			return "", &httpError{http.StatusNotFound, "no such channel"}
		}
		var exists bool
		err := h.db.QueryRow(ctx,
			"SELECT EXISTS (SELECT 1 FROM users WHERE lower(name) = $1 AND role IN ('streamer', 'admin'))", name).Scan(&exists)
		if err != nil {
			return "", err
		}
		if !exists {
			return "", &httpError{http.StatusNotFound, "no such channel"}
		}
		return name, nil
	case TargetBroadcast:
		// The recording is not looked up: it lives in the bucket, and a made-up
		// one only gives moderators a report they cannot open.
		stream, recording, ok := strings.Cut(req.TargetID, "/")
		if !ok || !session.ValidBroadcast(stream) || !recordingPattern.MatchString(recording) {
			return "", &httpError{http.StatusBadRequest, "target_id: need a stream and a recording, such as alice.hang/20260101T120000Z"}
		}
		return req.TargetID, nil
	case TargetClip:
		// The clip must exist, so a made-up id gives moderators nothing to open.
		var exists bool
		if clipPattern.MatchString(req.TargetID) {
			err := h.db.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM clips WHERE id = $1 AND gone_at IS NULL)", req.TargetID).Scan(&exists)
			if err != nil {
				return "", err
			}
		}
		if !exists {
			return "", &httpError{http.StatusNotFound, "no such clip"}
		}
		return req.TargetID, nil
	}
	return "", &httpError{http.StatusBadRequest, "target_type: need channel, broadcast or clip"}
}

func (h *Handler) create(w http.ResponseWriter, r *http.Request) {
	u, err := h.user(r)
	if err != nil {
		h.fail(w, err)
		return
	}
	if u == nil {
		h.fail(w, &httpError{http.StatusUnauthorized, "sign in first"})
		return
	}
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		h.fail(w, &httpError{http.StatusUnsupportedMediaType, "send application/json"})
		return
	}
	var req request
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		h.fail(w, &httpError{http.StatusBadRequest, "invalid JSON body"})
		return
	}
	if !slices.Contains(Reasons, req.Reason) {
		h.fail(w, &httpError{http.StatusBadRequest, "reason: need one of " + strings.Join(Reasons, ", ")})
		return
	}
	req.Note = strings.TrimSpace(req.Note)
	if utf8.RuneCountInString(req.Note) > MaxNote {
		h.fail(w, &httpError{http.StatusBadRequest, fmt.Sprintf("note: at most %d characters", MaxNote)})
		return
	}
	target, err := h.checkTarget(r.Context(), req)
	if err != nil {
		h.fail(w, err)
		return
	}
	if ok, wait := h.limit.Allow(u.ID, h.now()); !ok {
		h.fail(w, &httpError{http.StatusTooManyRequests, fmt.Sprintf("too many reports; wait %d s", int(math.Ceil(wait.Seconds())))})
		return
	}
	// A repeat of a report still open is accepted and dropped. The answer is
	// the same either way: it never says what became of a report.
	_, err = h.db.Exec(r.Context(),
		`INSERT INTO reports (reporter_id, target_type, target_id, reason, note) VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (reporter_id, target_type, target_id) WHERE status = 'open' DO NOTHING`,
		u.ID, req.TargetType, target, req.Reason, req.Note)
	if err != nil {
		h.fail(w, err)
		return
	}
	if req.TargetType == TargetClip {
		// Hidden until moderators have reviewed it; the answer to the reporter is unchanged.
		_, err = h.db.Exec(r.Context(),
			`UPDATE clips SET hidden_at = $2 WHERE id = $1 AND hidden_at IS NULL AND
			 (SELECT count(*) FROM reports WHERE target_type = 'clip' AND target_id = $1 AND status = 'open') >= $3`,
			target, h.now(), HideThreshold)
		if err != nil {
			h.fail(w, err)
			return
		}
	}
	log.Printf("report: user %s reported %s %s: %s", u.ID, req.TargetType, target, req.Reason)
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "received"})
}

// Report is one report as moderators see it.
type Report struct {
	ID         int64     `json:"id"`
	Reporter   string    `json:"reporter"`
	TargetType string    `json:"target_type"`
	TargetID   string    `json:"target_id"`
	Reason     string    `json:"reason"`
	Note       string    `json:"note"`
	CreatedAt  time.Time `json:"created_at"`
}

func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	u, err := h.user(r)
	switch {
	case err != nil:
		h.fail(w, err)
		return
	case u == nil:
		h.fail(w, &httpError{http.StatusUnauthorized, "sign in first"})
		return
	case u.Role != auth.Moderator && u.Role != auth.Admin:
		h.fail(w, &httpError{http.StatusForbidden, "only moderators and admins may read reports"})
		return
	}
	rows, err := h.db.Query(r.Context(),
		`SELECT r.id, u.name, r.target_type, r.target_id, r.reason, r.note, r.created_at
		 FROM reports r JOIN users u ON u.id = r.reporter_id
		 WHERE r.status = 'open' ORDER BY r.created_at DESC, r.id DESC LIMIT $1`, ListLimit)
	if err != nil {
		h.fail(w, err)
		return
	}
	reports, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Report])
	if err != nil {
		h.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reports": reports})
}

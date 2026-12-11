// Package follow keeps which channels each signed-in viewer follows and lists
// them with what each is doing now. See control/README.md.
package follow

import (
	"bytes"
	"cmp"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"github.com/pressly/goose/v3/lock"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/channel"
	"github.com/subculture-collective/zaal/control/directory"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

// MaxFollows is how many channels one account may follow.
const MaxFollows = 500

var channelPattern = regexp.MustCompile(`^[a-z0-9_]{3,25}$`)

//go:embed migrations/*.sql
var migrations embed.FS

// Migrate brings the follow table up to date. It has its own version table and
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
	store, err := database.NewStore(database.DialectPostgres, "follow_db_version")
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
		return fmt.Errorf("migrate follow: %w", err)
	}
	return nil
}

// Channel is a followed channel. The stream's title, category, tags, language
// and mature flag are set only while it is live, as in the directory.
type Channel struct {
	Name      string `json:"name"`
	Broadcast string `json:"broadcast"`
	Live      bool   `json:"live"`
	Viewers   int    `json:"viewers"`
	// StartedAt is the directory's, nil when the channel is not live.
	StartedAt *time.Time `json:"started_at"`
	// LastLiveAt is when the newest recording known of an offline channel began;
	// nil when it is live or none is known. See lastLive.
	LastLiveAt *time.Time `json:"last_live_at"`
	// Notify is whether the viewer wants the bell to announce this channel going live.
	Notify bool `json:"notify"`
	channel.Stream
}

// Handler serves the follow endpoints.
type Handler struct {
	db *pgxpool.Pool
	// user returns the user signed in on the request, or nil.
	user func(*http.Request) (*auth.User, error)
	// live returns the live channels; see directory.Directory.Live.
	live  func(context.Context) ([]directory.Channel, error)
	limit *ratelimit.Limiter
	now   func() time.Time
}

// New keeps follows in db.
func New(db *pgxpool.Pool, user func(*http.Request) (*auth.User, error), live func(context.Context) ([]directory.Channel, error)) *Handler {
	return &Handler{
		db:   db,
		user: user,
		live: live,
		// Thirty follows or unfollows at once, then one every 2 s, per user.
		limit: ratelimit.New(2*time.Second, 30),
		now:   time.Now,
	}
}

// Routes adds the endpoints to mux.
func (h *Handler) Routes(mux *http.ServeMux) {
	// Following changes state, so it refuses requests from other sites.
	protect := http.NewCrossOriginProtection()
	mux.HandleFunc("GET /api/follows", h.list)
	mux.Handle("PUT /api/channels/{channel}/follow", protect.Handler(http.HandlerFunc(h.follow)))
	mux.Handle("DELETE /api/channels/{channel}/follow", protect.Handler(http.HandlerFunc(h.unfollow)))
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
	log.Printf("follow: %v", err)
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "something went wrong; try again"})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// signedIn returns the user of the request, or answers it and returns nil.
func (h *Handler) signedIn(w http.ResponseWriter, r *http.Request) *auth.User {
	u, err := h.user(r)
	if err == nil && u == nil {
		err = &httpError{http.StatusUnauthorized, "sign in first"}
	}
	if err != nil {
		h.fail(w, err)
		return nil
	}
	return u
}

// changer is signedIn for a request that changes follows, which is rate limited.
func (h *Handler) changer(w http.ResponseWriter, r *http.Request) *auth.User {
	u := h.signedIn(w, r)
	if u == nil {
		return nil
	}
	if ok, wait := h.limit.Allow(u.ID, h.now()); !ok {
		seconds := int(math.Ceil(wait.Seconds()))
		w.Header().Set("Retry-After", fmt.Sprint(seconds))
		h.fail(w, &httpError{http.StatusTooManyRequests, fmt.Sprintf("too many changes; wait %d s", seconds)})
		return nil
	}
	return u
}

func (h *Handler) follow(w http.ResponseWriter, r *http.Request) {
	u := h.changer(w, r)
	if u == nil {
		return
	}
	notify, err := notifyOf(w, r)
	if err != nil {
		h.fail(w, err)
		return
	}
	if err := h.add(r.Context(), u.ID, r.PathValue("channel"), notify); err != nil {
		h.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// notifyOf reads the optional body {"notify": bool}; nil when there is none or it leaves notify out.
func notifyOf(w http.ResponseWriter, r *http.Request) (*bool, error) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
	if err != nil {
		return nil, &httpError{http.StatusBadRequest, "the request body is too large or unreadable"}
	}
	if len(body) == 0 {
		return nil, nil
	}
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		return nil, &httpError{http.StatusUnsupportedMediaType, "send application/json"}
	}
	var in struct {
		Notify *bool `json:"notify"`
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&in); err != nil {
		return nil, &httpError{http.StatusBadRequest, `the body is {"notify": true or false}`}
	}
	return in.Notify, nil
}

// add makes follower follow the channel of the streamer or admin whose display
// name is name in lower case. A follow that exists is left as it is, except that a notify that is
// not nil sets it, whether the follow is new or not; a new follow with none notifies.
func (h *Handler) add(ctx context.Context, follower, name string, notify *bool) error {
	noChannel := &httpError{http.StatusNotFound, "no such channel"}
	if !channelPattern.MatchString(name) {
		return noChannel
	}
	var id string
	err := h.db.QueryRow(ctx,
		"SELECT id FROM users WHERE lower(name) = $1 AND role IN ('streamer', 'admin')", name).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return noChannel
	}
	if err != nil {
		return err
	}
	tx, err := h.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// One account's follows take turns, so two at once cannot pass the limit.
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('follows:' || $1, 0))", follower); err != nil {
		return err
	}
	var count int
	var followed bool
	err = tx.QueryRow(ctx,
		"SELECT count(*), coalesce(bool_or(channel_id = $2), false) FROM follows WHERE follower_id = $1",
		follower, id).Scan(&count, &followed)
	if err != nil {
		return err
	}
	if followed {
		if notify != nil {
			if _, err := tx.Exec(ctx, "UPDATE follows SET notify = $3 WHERE follower_id = $1 AND channel_id = $2", follower, id, *notify); err != nil {
				return err
			}
		}
		return tx.Commit(ctx)
	}
	if count >= MaxFollows {
		return &httpError{http.StatusConflict, fmt.Sprintf("you can follow at most %d channels", MaxFollows)}
	}
	if _, err := tx.Exec(ctx, "INSERT INTO follows (follower_id, channel_id, notify) VALUES ($1, $2, coalesce($3, true))", follower, id, notify); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// unfollow succeeds whether or not there was a follow. It does not ask for the
// streamer role, so a follow of a channel that has gone can still be removed.
func (h *Handler) unfollow(w http.ResponseWriter, r *http.Request) {
	u := h.changer(w, r)
	if u == nil {
		return
	}
	_, err := h.db.Exec(r.Context(),
		"DELETE FROM follows WHERE follower_id = $1 AND channel_id = (SELECT id FROM users WHERE lower(name) = $2)",
		u.ID, r.PathValue("channel"))
	if err != nil {
		h.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// lastLive selects the viewer's ($1) followed channels, each with its newest
// recording in recording_stats (control/vod), or null. Recordings are named by
// when they began, and have a row there once a list or a play saw them, which
// the watch page does for a live stream. Reading the bucket instead would cost
// a request per channel.
const lastLive = `SELECT u.name, f.notify,
		(SELECT max(s.recording) FROM recording_stats s WHERE s.broadcast = lower(u.name) || '.hang')
	FROM follows f JOIN users u ON u.id = f.channel_id
	WHERE f.follower_id = $1 AND u.role IN ('streamer', 'admin')`

func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	u := h.signedIn(w, r)
	if u == nil {
		return
	}
	// What is live is the directory's shared reading. When it fails, which the
	// directory logs, the follows are still listed, with none live, as search does.
	live, err := h.live(r.Context())
	if err != nil {
		live = nil
	}
	liveNow := map[string]directory.Channel{}
	for _, c := range live {
		liveNow[c.Broadcast] = c
	}
	rows, err := h.db.Query(r.Context(), lastLive, u.ID)
	if err != nil {
		h.fail(w, err)
		return
	}
	defer rows.Close()
	channels := []Channel{}
	for rows.Next() {
		var name string
		var notify bool
		var recording *string
		if err := rows.Scan(&name, &notify, &recording); err != nil {
			h.fail(w, err)
			return
		}
		c := Channel{Name: name, Broadcast: auth.Broadcast(name), Notify: notify, Stream: channel.Stream{Tags: []string{}}}
		if now, ok := liveNow[c.Broadcast]; ok {
			c.Live, c.Viewers, c.StartedAt, c.Stream = true, now.Viewers, &now.StartedAt, now.Stream
		} else if recording != nil {
			// The name may carry a fraction of a second, which Parse takes.
			if at, err := time.Parse("20060102T150405Z", *recording); err == nil {
				c.LastLiveAt = &at
			}
		}
		channels = append(channels, c)
	}
	if err := rows.Err(); err != nil {
		h.fail(w, err)
		return
	}
	slices.SortFunc(channels, compare)
	writeJSON(w, http.StatusOK, map[string]any{"channels": channels})
}

// compare puts live channels first, the most watched first, then offline ones,
// the most recently live first and those never seen live last.
func compare(a, b Channel) int {
	if a.Live != b.Live {
		if a.Live {
			return -1
		}
		return 1
	}
	last := func(c Channel) time.Time {
		if c.LastLiveAt == nil {
			return time.Time{}
		}
		return *c.LastLiveAt
	}
	return cmp.Or(cmp.Compare(b.Viewers, a.Viewers), last(b).Compare(last(a)), strings.Compare(a.Broadcast, b.Broadcast))
}

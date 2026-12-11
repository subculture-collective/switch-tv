// Package directory lists the channels that are live and counts their viewers.
//
// A channel is live while the relay announces its broadcast. The relay is where
// viewers get the stream, so its list covers every way of publishing, drops a
// stream however it ended, and is still right after a restart of the control
// plane. The ingest gateway could report connections instead, but WHIP media
// does not pass through it, so it would not see a WHIP streamer disappear.
//
// Viewer counts are approximate: each player sends a heartbeat, and a viewer
// counts until two and a half intervals pass without one. They are kept in
// memory, so each instance counts on its own and a restart starts from zero.
package directory

import (
	"cmp"
	"context"
	"encoding/json"
	"log"
	"maps"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/subculture-collective/zaal/control/channel"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

// DefaultHeartbeat is how often players report when Config.Heartbeat is zero.
const DefaultHeartbeat = 30 * time.Second

const (
	// How long one reading of the relay and the counts serves every request.
	refreshEvery = time.Second
	// How long the relay and the database have to answer.
	refreshTimeout = 2 * time.Second
)

var (
	viewerPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
	// A user's channel, as auth.Broadcast names it. Heartbeats for anything else
	// are not kept.
	channelPattern = regexp.MustCompile(`^[a-z0-9_]{3,25}\.hang$`)
)

// Channel is a live channel, with what its streamer says about the stream.
type Channel struct {
	Name      string `json:"name"`
	Broadcast string `json:"broadcast"`
	Viewers   int    `json:"viewers"`
	// StartedAt is when this directory first saw the broadcast announced, so a
	// restart of the control plane moves it to the restart. See Directory.seen.
	StartedAt time.Time `json:"started_at"`
	channel.Stream
}

// Config configures a Directory.
type Config struct {
	// Announced returns the broadcasts the relay has now; see Relay.
	Announced func(context.Context) ([]string, error)
	// ChannelNames returns the display name of each of the broadcasts that is a
	// user's channel; see auth.Service.ChannelNames.
	ChannelNames func(context.Context, []string) (map[string]string, error)
	// Streams returns the title, category, tags, language and mature flag of
	// each of the broadcasts that has them; see channel.Streams. Nil lists
	// channels without them.
	Streams func(context.Context, []string) (map[string]channel.Stream, error)
	// ClientIP is the address a request counts against.
	ClientIP func(*http.Request) string
	// DB is what search reads channels and clips from. Without it there is no
	// GET /api/search.
	DB Querier
	// Heartbeat is how often players report; DefaultHeartbeat if zero.
	Heartbeat time.Duration
}

// Directory serves the directory endpoints.
type Directory struct {
	cfg     Config
	viewers *viewers
	now     func() time.Time

	searchLimit *ratelimit.Limiter

	mu       sync.Mutex
	channels []Channel
	// seen is when each live broadcast was first seen announced. Neither the
	// relay nor the database knows when a stream started, so this is the
	// closest the directory has; it is kept in memory like the viewer counts.
	seen   map[string]time.Time
	err    error
	readAt time.Time
}

// New returns a directory.
func New(cfg Config) *Directory {
	cfg.Heartbeat = cmp.Or(cfg.Heartbeat, DefaultHeartbeat)
	return &Directory{cfg: cfg, viewers: newViewers(cfg.Heartbeat * 5 / 2), now: time.Now, searchLimit: newSearchLimit(), seen: map[string]time.Time{}}
}

// Handler serves GET /api/directory, GET /api/categories, POST /api/directory/heartbeat and, with
// Config.DB, GET /api/search, none of which needs a session.
func (d *Directory) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/directory", d.list)
	mux.HandleFunc("POST /api/directory/heartbeat", d.heartbeat)
	mux.HandleFunc("GET /api/categories", d.categoryList)
	if d.cfg.DB != nil {
		mux.HandleFunc("GET /api/search", d.search)
	}
	return http.NewCrossOriginProtection().Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	}))
}

func (d *Directory) list(w http.ResponseWriter, r *http.Request) {
	channels, err := d.live(r.Context())
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "cannot tell what is live now; try again"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"channels": channels})
}

// Live returns the live channels as GET /api/directory lists them, for
// control/follow. The slice is shared: do not change it.
func (d *Directory) Live(ctx context.Context) ([]Channel, error) { return d.live(ctx) }

// live returns the live channels, the most watched first. Requests within
// refreshEvery share one reading, however many viewers have the directory open.
func (d *Directory) live(ctx context.Context) ([]Channel, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	now := d.now()
	if !d.readAt.IsZero() && now.Sub(d.readAt) < refreshEvery {
		return d.channels, d.err
	}
	// Others share the reading, so one caller going away does not cancel it.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), refreshTimeout)
	defer cancel()
	channels, err := d.read(ctx, now)
	// Once per outage, not once a second.
	if err != nil && d.err == nil {
		log.Printf("directory: %v", err)
	} else if err == nil && d.err != nil {
		log.Print("directory: reading live channels again")
	}
	d.channels, d.err, d.readAt = channels, err, now
	return channels, err
}

func (d *Directory) read(ctx context.Context, now time.Time) ([]Channel, error) {
	broadcasts, err := d.cfg.Announced(ctx)
	if err != nil {
		return nil, err
	}
	names, err := d.cfg.ChannelNames(ctx, broadcasts)
	if err != nil {
		return nil, err
	}
	streams := map[string]channel.Stream{}
	if d.cfg.Streams != nil && len(names) > 0 {
		if streams, err = d.cfg.Streams(ctx, slices.Collect(maps.Keys(names))); err != nil {
			return nil, err
		}
	}
	counts := d.viewers.counts(now)
	// Broadcasts that ended are forgotten, so a channel that goes live again starts anew.
	maps.DeleteFunc(d.seen, func(broadcast string, _ time.Time) bool { _, live := names[broadcast]; return !live })
	channels := make([]Channel, 0, len(names))
	for broadcast, name := range names {
		if _, ok := d.seen[broadcast]; !ok {
			d.seen[broadcast] = now.UTC()
		}
		stream := streams[broadcast]
		if stream.Tags == nil {
			stream.Tags = []string{}
		}
		channels = append(channels, Channel{Name: name, Broadcast: broadcast, Viewers: counts[broadcast], StartedAt: d.seen[broadcast], Stream: stream})
	}
	slices.SortFunc(channels, func(a, b Channel) int {
		return cmp.Or(cmp.Compare(b.Viewers, a.Viewers), cmp.Compare(a.Broadcast, b.Broadcast))
	})
	return channels, nil
}

// heartbeat records that a player is watching a broadcast, and answers with how
// long it should wait before the next one.
func (d *Directory) heartbeat(w http.ResponseWriter, r *http.Request) {
	var req struct {
		// A random ID the player makes for itself; it identifies no one.
		Viewer    string `json:"viewer"`
		Broadcast string `json:"broadcast"`
	}
	// Requiring the JSON media type keeps plain HTML forms from posting here.
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "send application/json"})
		return
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil ||
		!viewerPattern.MatchString(req.Viewer) || req.Broadcast == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "send a viewer ID and a broadcast"})
		return
	}
	// Kept before the channel is live too, so a viewer who is waiting for it
	// counts as soon as it is.
	if channelPattern.MatchString(req.Broadcast) {
		d.viewers.beat(d.cfg.ClientIP(r), req.Viewer, req.Broadcast, d.now())
	}
	writeJSON(w, http.StatusOK, map[string]int64{"interval_ms": d.cfg.Heartbeat.Milliseconds()})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Printf("directory: write reply: %v", err)
	}
}

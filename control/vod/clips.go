package vod

import (
	"context"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"math"
	"mime"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"github.com/pressly/goose/v3/lock"

	"github.com/subculture-collective/zaal/control/internal/ratelimit"
	"github.com/subculture-collective/zaal/control/internal/s3"
	"github.com/subculture-collective/zaal/control/session"
)

const (
	// MaxClip is the longest clip of a recording, and MaxLiveClip of a stream
	// that is live.
	MaxClip     = 60 * time.Second
	MaxLiveClip = 30 * time.Second
	minClip     = time.Second
	// liveWait is how long a clip of a live stream waits for the recorder to
	// store the moment the viewer clipped.
	liveWait = 15 * time.Second
	// A clip's source is checked when its page is opened at most this often,
	// and by Sweep at least this often.
	checkOnOpen  = time.Hour
	checkInSweep = 24 * time.Hour
	// goneKept is how long a clip whose source was deleted keeps answering 410
	// before its row is deleted too.
	goneKept     = 30 * 24 * time.Hour
	segmentLimit = 64 << 20
	// renameWindow is how long after making a clip its creator may rename it,
	// and maxTitle the longest title, in characters.
	renameWindow = 24 * time.Hour
	maxTitle     = 100
)

var clipID = regexp.MustCompile(`^[A-Za-z0-9_-]{12}$`)

//go:embed migrations/*.sql
var migrations embed.FS

// Migrate brings the clip table up to date. It has its own version table and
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
	store, err := database.NewStore(database.DialectPostgres, "vod_db_version")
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
		return fmt.Errorf("migrate vod: %w", err)
	}
	return nil
}

// Clips serves /api/clips: stretches of a recording that a signed-in viewer
// marked, each with its own link. A clip copies no media: its playlists are
// byte ranges of the recording's segments. See control/README.md.
type Clips struct {
	vod *Handler
	db  *pgxpool.Pool
	// viewer returns the ID of the user signed in on the request, or "".
	viewer func(*http.Request) (string, error)
	limit  *ratelimit.Limiter
	sleep  func(context.Context, time.Duration) error
}

// NewClips serves clips of the recordings vod serves, kept in db.
func NewClips(vod *Handler, db *pgxpool.Pool, viewer func(*http.Request) (string, error)) *Clips {
	return &Clips{
		vod:    vod,
		db:     db,
		viewer: viewer,
		// Each clip reads the bucket up to a few dozen times.
		limit: ratelimit.New(20*time.Second, 5),
		sleep: func(ctx context.Context, d time.Duration) error {
			select {
			case <-time.After(d):
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
	}
}

// Routes adds the endpoints to mux.
func (c *Clips) Routes(mux *http.ServeMux) {
	// It changes state, so it refuses requests from other sites, as control/auth does.
	mux.Handle("POST /api/clips", http.NewCrossOriginProtection().Handler(http.HandlerFunc(c.create)))
	mux.Handle("PATCH /api/clips/{id}", http.NewCrossOriginProtection().Handler(http.HandlerFunc(c.rename)))
	mux.HandleFunc("GET /api/clips", c.list)
	mux.HandleFunc("GET /api/clips/{id}", c.get)
	mux.HandleFunc("GET /api/clips/{id}/index.m3u8", c.multivariant)
	mux.HandleFunc("GET /api/clips/{id}/{rendition}/index.m3u8", c.media)
}

// Clip is what GET /api/clips/{id} answers.
type Clip struct {
	ID        string `json:"id"`
	Broadcast string `json:"broadcast"`
	Recording string `json:"recording"`
	// By is the display name of the viewer who made it.
	By string `json:"by"`
	// StartedAt is the capture time of its first frame, nil without a clock.
	StartedAt  *time.Time `json:"started_at"`
	DurationMS int64      `json:"duration_ms"`
	CreatedAt  time.Time  `json:"created_at"`
	Playlist   string     `json:"playlist"`
	Page       string     `json:"page"`
	// Views is how many times its page was opened.
	Views int `json:"views"`
	// Category is the stream's category when the clip was made, if known.
	Category string `json:"category,omitempty"`
	// Title is what its creator named it; empty until then.
	Title string `json:"title,omitempty"`
	// CanRename is set on GET /api/clips/{id} when the viewer made the clip and
	// may still rename it.
	CanRename bool `json:"can_rename,omitempty"`
}

// clipRendition is one rendition of a clip, as stored.
type clipRendition struct {
	Name    string `json:"name"`
	Kind    string `json:"kind"`
	Codec   string `json:"codec,omitempty"`
	Width   int    `json:"width,omitempty"`
	Height  int    `json:"height,omitempty"`
	Peak    int64  `json:"peak"`
	Average int64  `json:"average"`
	Parts   []part `json:"parts"`
}

// part is a recorded segment, or the byte range of one, in a clip.
type part struct {
	URI     string     `json:"uri"`
	Init    string     `json:"init"`
	Seconds float64    `json:"seconds"`
	Capture *time.Time `json:"capture,omitempty"`
	Offset  int64      `json:"offset,omitempty"`
	// Length is the range's size; 0 is the whole segment.
	Length int64 `json:"length,omitempty"`
	// Bytes is how many bytes it plays, for the bitrate.
	Bytes int64 `json:"bytes"`
}

type clipRequest struct {
	Broadcast string `json:"broadcast"`
	// Recording names a finished recording; without it the clip is of the
	// live stream's recording in progress.
	Recording string `json:"recording"`
	// StartMS is the position in the recording's playlist where the clip starts.
	StartMS    int64 `json:"start_ms"`
	DurationMS int64 `json:"duration_ms"`
	// AtMS is the capture time, in Unix milliseconds, of the live frame on the
	// viewer's screen, where the clip ends; by default the newest stored frame.
	AtMS *int64 `json:"at_ms"`
}

func (c *Clips) create(w http.ResponseWriter, r *http.Request) {
	h := c.vod
	if h.store == nil {
		h.fail(w, r, &httpError{http.StatusServiceUnavailable, "recordings are not configured"})
		return
	}
	userID, err := c.viewer(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if userID == "" {
		h.fail(w, r, &httpError{http.StatusUnauthorized, "sign in first"})
		return
	}
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		h.fail(w, r, &httpError{http.StatusUnsupportedMediaType, "send application/json"})
		return
	}
	var req clipRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		h.fail(w, r, &httpError{http.StatusBadRequest, "invalid JSON body"})
		return
	}
	limit := MaxClip
	if req.Recording == "" {
		limit = MaxLiveClip
	}
	length := time.Duration(req.DurationMS) * time.Millisecond
	switch {
	case !session.ValidBroadcast(req.Broadcast):
		err = &httpError{http.StatusBadRequest, "broadcast: need a name such as alice.hang"}
	case req.Recording != "" && !recordingName.MatchString(req.Recording):
		err = &httpError{http.StatusBadRequest, "recording: no such recording"}
	case length < minClip || length > limit:
		err = &httpError{http.StatusBadRequest, fmt.Sprintf("duration_ms: need %d to %d", minClip.Milliseconds(), limit.Milliseconds())}
	case req.StartMS < 0:
		err = &httpError{http.StatusBadRequest, "start_ms: need 0 or more"}
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if ok, wait := c.limit.Allow(userID, h.now()); !ok {
		w.Header().Set("Retry-After", fmt.Sprint(int(math.Ceil(wait.Seconds()))))
		h.fail(w, r, &httpError{http.StatusTooManyRequests, "too many clips; wait a little"})
		return
	}
	var cut *cutClip
	if req.Recording == "" {
		cut, err = c.cutLive(r.Context(), req.Broadcast, length, req.AtMS)
	} else {
		cut, err = c.cutRecording(r.Context(), req.Broadcast, req.Recording, req.StartMS, length)
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	clip, err := c.save(r.Context(), userID, cut)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	log.Printf("vod: user %s clipped %s/%s as %s", userID, cut.broadcast, cut.recording, clip.ID)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(clip)
}

// cutClip is a clip before it is stored.
type cutClip struct {
	broadcast, recording string
	renditions           []clipRendition
}

func (cut *cutClip) duration() (time.Duration, *time.Time) {
	var total float64
	for _, p := range cut.renditions[0].Parts {
		total += p.Seconds
	}
	return time.Duration(total * float64(time.Second)), cut.renditions[0].Parts[0].Capture
}

// timeline places a rendition's segments on one clock shared by every
// rendition: capture time when the recording has one, otherwise presentation
// time. ok is false for a segment it cannot place.
func timeline(s Segment, wall bool) (float64, bool) {
	if wall {
		if s.Capture == nil {
			return 0, false
		}
		return float64(s.Capture.UnixMicro()) / 1e6, true
	}
	if s.Timescale <= 0 {
		return 0, false
	}
	return float64(s.Start) / float64(s.Timescale), true
}

// hasClock says whether every segment carries a capture time.
func hasClock(segments []Segment) bool {
	for _, s := range segments {
		if s.Capture == nil {
			return false
		}
	}
	return len(segments) > 0
}

// span is where a rendition's stored media starts and ends on the timeline.
func span(segments []Segment, wall bool) (from, to float64, ok bool) {
	if len(segments) == 0 {
		return 0, 0, false
	}
	first, ok1 := timeline(segments[0], wall)
	last, ok2 := timeline(segments[len(segments)-1], wall)
	return first, last + seconds(segments, len(segments)-1), ok1 && ok2
}

// cutRecording clips a finished recording from a position in its playlist.
func (c *Clips) cutRecording(ctx context.Context, broadcast, recording string, startMS int64, length time.Duration) (*cutClip, error) {
	h := c.vod
	source, err := h.finishedIndex(ctx, broadcast, recording, sourceRendition)
	if err != nil {
		return nil, err
	}
	wall := hasClock(source.Segments)
	// The playlist's position runs through gaps, as seconds() does.
	position := float64(startMS) / 1000
	from, at := 0.0, 0.0
	for i, s := range source.Segments {
		l := seconds(source.Segments, i)
		if position < at+l || i == len(source.Segments)-1 {
			begin, ok := timeline(s, wall)
			if !ok {
				return nil, &httpError{http.StatusConflict, "this recording cannot be clipped"}
			}
			from = begin + position - at
			break
		}
		at += l
	}
	_, end, _ := span(source.Segments, wall)
	to := min(from+length.Seconds(), end)
	if to-from < minClip.Seconds() {
		return nil, &httpError{http.StatusBadRequest, "start_ms: past the end of the recording"}
	}
	indexes, err := c.renditions(ctx, broadcast, recording, func(name string) (*Index, error) {
		index, err := h.finishedIndex(ctx, broadcast, recording, name)
		if err != nil {
			return nil, err
		}
		return index, nil
	})
	if err != nil {
		return nil, err
	}
	return c.cut(ctx, broadcast, recording, indexes, wall, from, to)
}

// cutLive clips the end of the recording a live stream is making.
func (c *Clips) cutLive(ctx context.Context, broadcast string, length time.Duration, atMS *int64) (*cutClip, error) {
	h := c.vod
	notRecording := &httpError{http.StatusConflict, "this stream is not being recorded now"}
	names, err := h.recordings(ctx, broadcast)
	if err != nil {
		return nil, err
	}
	if len(names) == 0 {
		return nil, notRecording
	}
	recording := names[0]
	deadline := h.now().Add(liveWait)
	source, modified, err := h.liveIndex(ctx, broadcast, recording, sourceRendition, nil, time.Time{})
	if err != nil {
		return nil, err
	}
	if len(source.Segments) == 0 || h.now().Sub(modified) > recentSegment {
		return nil, notRecording
	}
	wall := hasClock(source.Segments)
	// Without a clock the clip ends at the newest stored frame.
	var target *float64
	if wall && atMS != nil {
		now := h.now()
		at := min(max(*atMS, now.Add(-time.Minute).UnixMilli()), now.UnixMilli())
		t := float64(at) / 1000
		target = &t
	}
	wait := func(name string, index *Index) (*Index, error) {
		for {
			_, end, _ := span(index.Segments, wall)
			if target == nil || end >= *target || !h.now().Before(deadline) {
				return index, nil
			}
			if err := c.sleep(ctx, time.Second); err != nil {
				return nil, err
			}
			if index, _, err = h.liveIndex(ctx, broadcast, recording, name, index, time.Time{}); err != nil {
				return nil, err
			}
		}
	}
	if source, err = wait(sourceRendition, source); err != nil {
		return nil, err
	}
	start, end, _ := span(source.Segments, wall)
	to := end
	if target != nil {
		to = min(*target, end)
	}
	from := max(start, to-length.Seconds())
	if to-from < minClip.Seconds() {
		return nil, &httpError{http.StatusConflict, "too little of this stream is recorded yet"}
	}
	indexes, err := c.renditions(ctx, broadcast, recording, func(name string) (*Index, error) {
		if name == sourceRendition {
			return source, nil
		}
		index, _, err := h.liveIndex(ctx, broadcast, recording, name, nil, time.Time{})
		if err != nil {
			return nil, err
		}
		// The source's cut may run on to the end of its fragment, up to a second.
		t := min(to+1, end)
		target = &t
		return wait(name, index)
	})
	if err != nil {
		return nil, err
	}
	return c.cut(ctx, broadcast, recording, indexes, wall, from, to)
}

// renditions reads each rendition of a recording with read: the source first,
// then the other videos, then the first sound.
func (c *Clips) renditions(ctx context.Context, broadcast, recording string, read func(string) (*Index, error)) (map[string]*Index, error) {
	names, err := c.vod.folders(ctx, c.vod.prefix+broadcast+"/"+recording+"/")
	if err != nil {
		return nil, err
	}
	found := map[string]*Index{}
	audio := false
	for _, name := range names {
		if !renditionName.MatchString(name) {
			continue
		}
		index, err := read(name)
		var missing *httpError
		if errors.As(err, &missing) || errors.Is(err, s3.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if index.Kind == "audio" {
			if audio {
				continue
			}
			audio = true
		}
		if len(index.Segments) > 0 {
			found[name] = index
		}
	}
	if found[sourceRendition] == nil {
		return nil, &httpError{http.StatusNotFound, "no such recording"}
	}
	return found, nil
}

// cut makes each rendition's parts between from and to on the timeline. The
// source is cut first, at its fragments, and the other renditions to the
// stretch it plays, so that every track starts at or before the source's
// first frame and ends at or after its last: a player's buffer is where all
// of them have media. A rendition that does not cover that stretch is left
// out.
func (c *Clips) cut(ctx context.Context, broadcast, recording string, indexes map[string]*Index, wall bool, from, to float64) (*cutClip, error) {
	cut := &cutClip{broadcast: broadcast, recording: recording}
	source, from, to, err := c.cutRendition(ctx, broadcast, recording, sourceRendition, indexes[sourceRendition], wall, from, to)
	if err != nil {
		return nil, err
	}
	if source == nil || source.Kind != "video" {
		return nil, &httpError{http.StatusConflict, "this stretch of the recording cannot be clipped"}
	}
	videos := []variant{{name: sourceRendition}}
	byName := map[string]clipRendition{sourceRendition: *source}
	var audio *clipRendition
	for name, index := range indexes {
		if name == sourceRendition || (wall && !hasClock(index.Segments)) {
			continue
		}
		if start, end, ok := span(index.Segments, wall); !ok || start > from+1 || end < to-1 {
			continue
		}
		r, _, _, err := c.cutRendition(ctx, broadcast, recording, name, index, wall, from, to)
		if err != nil {
			return nil, err
		}
		if r == nil {
			continue
		}
		switch r.Kind {
		case "video":
			byName[name] = *r
			videos = append(videos, variant{name: name, track: track{height: r.Height}})
		case "audio":
			audio = r
		}
	}
	sortVariants(videos)
	for _, v := range videos {
		cut.renditions = append(cut.renditions, byName[v.name])
	}
	if audio != nil {
		cut.renditions = append(cut.renditions, *audio)
	}
	return cut, nil
}

// cutRendition makes one rendition's parts: whole segments inside the clip,
// and at each end the byte range of the fragments that fall in it. A video
// clip starts at the last sync sample at or before from, so it decodes on its
// own. It returns where on the timeline the parts start and end.
func (c *Clips) cutRendition(ctx context.Context, broadcast, recording, name string, index *Index, wall bool, from, to float64) (r *clipRendition, start, end float64, err error) {
	h := c.vod
	r = &clipRendition{Name: name, Kind: index.Kind}
	segments := index.Segments
	for i, s := range segments {
		begin, ok := timeline(s, wall)
		if !ok || s.Timescale <= 0 {
			return nil, 0, 0, nil
		}
		length := seconds(segments, i)
		startAt, endAt := begin, begin+length
		if endAt <= from || begin >= to {
			continue
		}
		p := part{URI: s.URI, Init: s.Init, Seconds: length, Capture: s.Capture, Bytes: s.Bytes}
		timescale := float64(s.Timescale)
		mediaEnd := begin + float64(s.Duration)/timescale
		if begin < from || mediaEnd > to {
			info, err := h.readInitSegment(ctx, broadcast, recording, name, s.Init)
			if err != nil {
				return nil, 0, 0, err
			}
			data, _, err := h.store.ReadAll(ctx, h.prefix+broadcast+"/"+recording+"/"+name+"/"+s.URI, segmentLimit)
			if err != nil {
				return nil, 0, 0, err
			}
			frags, ok := readFragments(data, info.defaults)
			if !ok {
				return nil, 0, 0, fmt.Errorf("%s/%s/%s/%s: unreadable segment", broadcast, recording, name, s.URI)
			}
			when := func(f fragment) float64 { return begin + float64(f.start-s.Start)/timescale }
			first := 0
			for j, f := range frags {
				if when(f) > from {
					break
				}
				if f.sync {
					first = j
				}
			}
			last := len(frags) - 1
			for j := first + 1; j < len(frags); j++ {
				if when(frags[j]) >= to {
					last = j - 1
					break
				}
			}
			startAt = when(frags[first])
			if last < len(frags)-1 {
				endAt = when(frags[last]) + float64(frags[last].duration)/timescale
			}
			p.Offset = frags[first].offset
			p.Length = frags[last].offset + frags[last].size - p.Offset
			p.Bytes = p.Length
			p.Seconds = endAt - startAt
			if p.Capture != nil {
				at := p.Capture.Add(time.Duration((startAt - begin) * float64(time.Second)))
				p.Capture = &at
			}
			if p.Offset == 0 && p.Length == int64(len(data)) {
				p.Length = 0
			}
		}
		if len(r.Parts) == 0 {
			start = startAt
		}
		end = endAt
		r.Parts = append(r.Parts, p)
	}
	if len(r.Parts) == 0 {
		return nil, 0, 0, nil
	}
	info, err := h.readInitSegment(ctx, broadcast, recording, name, r.Parts[0].Init)
	if err != nil {
		return nil, 0, 0, err
	}
	r.Codec, r.Width, r.Height = info.codec, info.width, info.height
	var bits, secs float64
	for _, p := range r.Parts {
		if p.Seconds > 0 {
			r.Peak = max(r.Peak, int64(math.Ceil(float64(p.Bytes*8)/p.Seconds)))
		}
		bits += float64(p.Bytes * 8)
		secs += p.Seconds
	}
	if secs > 0 {
		r.Average = int64(math.Ceil(bits / secs))
	}
	return r, start, end, nil
}

func (c *Clips) save(ctx context.Context, userID string, cut *cutClip) (*Clip, error) {
	id := make([]byte, 9)
	_, _ = rand.Read(id)
	renditions, err := json.Marshal(cut.renditions)
	if err != nil {
		return nil, err
	}
	length, started := cut.duration()
	_, err = c.db.Exec(ctx,
		// The category is the one the channel's streamer has set now (control/channel), if any.
		`INSERT INTO clips (id, user_id, broadcast, recording, started_at, duration_ms, renditions, created_at, checked_at, category)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, (
			SELECT nullif(ci.category, '') FROM channel_info ci JOIN users u ON u.id = ci.user_id
			WHERE lower(u.name) || '.hang' = $3))`,
		base64.RawURLEncoding.EncodeToString(id), userID, cut.broadcast, cut.recording, started, length.Milliseconds(), renditions, c.vod.now())
	if err != nil {
		return nil, err
	}
	clip, _, err := c.load(ctx, base64.RawURLEncoding.EncodeToString(id))
	return clip, err
}

// storedClip is a clip's row.
type storedClip struct {
	renditions []clipRendition
	checkedAt  time.Time
	gone       bool
	userID     string
	// hidden is set when reports hid the clip (control/report): only its
	// creator and moderators may then open it.
	hidden bool
}

var errGone = &httpError{http.StatusGone, "the broadcast this clip came from has been deleted"}

// load reads a clip; a clip whose source is gone is errGone.
func (c *Clips) load(ctx context.Context, id string) (*Clip, *storedClip, error) {
	if !clipID.MatchString(id) {
		return nil, nil, &httpError{http.StatusNotFound, "no such clip"}
	}
	var clip Clip
	var stored storedClip
	var renditions []byte
	var goneAt, hiddenAt *time.Time
	var category *string
	err := c.db.QueryRow(ctx, `SELECT c.id, c.broadcast, c.recording, u.name, c.started_at, c.duration_ms, c.created_at,
		c.renditions, c.checked_at, c.gone_at, c.views, c.category, c.title, c.user_id, c.hidden_at FROM clips c JOIN users u ON u.id = c.user_id WHERE c.id = $1`, id).
		Scan(&clip.ID, &clip.Broadcast, &clip.Recording, &clip.By, &clip.StartedAt, &clip.DurationMS, &clip.CreatedAt,
			&renditions, &stored.checkedAt, &goneAt, &clip.Views, &category, &clip.Title, &stored.userID, &hiddenAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, &httpError{http.StatusNotFound, "no such clip"}
	}
	if err != nil {
		return nil, nil, err
	}
	if goneAt != nil {
		return nil, nil, errGone
	}
	if err := json.Unmarshal(renditions, &stored.renditions); err != nil || len(stored.renditions) == 0 {
		return nil, nil, fmt.Errorf("clip %s: bad renditions: %v", id, err)
	}
	stored.hidden = hiddenAt != nil
	if category != nil {
		clip.Category = *category
	}
	clip.Playlist = "/api/clips/" + clip.ID + "/index.m3u8"
	clip.Page = "/clip.html?id=" + clip.ID
	return &clip, &stored, nil
}

// visible reports whether the viewer may open the clip: anyone may, unless
// reports hid it, and then only its creator, moderators and admins. Others get
// the same answer as for a clip that does not exist.
func (c *Clips) visible(r *http.Request, stored *storedClip) error {
	if !stored.hidden {
		return nil
	}
	viewer, err := c.viewer(r)
	if err != nil {
		return err
	}
	if viewer != "" {
		if viewer == stored.userID {
			return nil
		}
		var staff bool
		err := c.db.QueryRow(r.Context(), "SELECT role IN ('moderator', 'admin') FROM users WHERE id = $1", viewer).Scan(&staff)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if staff {
			return nil
		}
	}
	return &httpError{http.StatusNotFound, "no such clip"}
}

// get answers GET /api/clips/{id}, first checking, at most once an hour, that
// the clip's source is still in the bucket.
func (c *Clips) get(w http.ResponseWriter, r *http.Request) {
	h := c.vod
	if h.store == nil {
		h.fail(w, r, &httpError{http.StatusServiceUnavailable, "recordings are not configured"})
		return
	}
	clip, stored, err := c.load(r.Context(), r.PathValue("id"))
	if err == nil {
		err = c.visible(r, stored)
	}
	if err == nil && h.now().Sub(stored.checkedAt) > checkOnOpen {
		var present bool
		if present, err = c.check(r.Context(), clip.ID, clip.Broadcast, clip.Recording, stored.renditions); err == nil && !present {
			err = errGone
		}
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	// A signed-in viewer who made the clip is told whether they may rename it.
	if viewer, err := c.viewer(r); err == nil && viewer != "" && viewer == stored.userID {
		clip.CanRename = h.now().Sub(clip.CreatedAt) <= renameWindow
	}
	// The page's own request counts as a view.
	if _, err := c.db.Exec(r.Context(), "UPDATE clips SET views = views + 1 WHERE id = $1", clip.ID); err != nil {
		log.Printf("vod: count a view of clip %s: %v", clip.ID, err)
	} else {
		clip.Views++
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(clip)
}

// check looks for the oldest objects a clip plays, the first rendition's
// initialization segment and first segment, which the bucket's lifecycle rule
// deletes first, and records the answer: when either is gone, the clip is
// marked gone.
func (c *Clips) check(ctx context.Context, id, broadcast, recording string, renditions []clipRendition) (bool, error) {
	h := c.vod
	first := renditions[0]
	folder := h.prefix + broadcast + "/" + recording + "/" + first.Name + "/"
	present := true
	for _, file := range []string{first.Parts[0].Init, first.Parts[0].URI} {
		_, err := h.store.Head(ctx, folder+file)
		if errors.Is(err, s3.ErrNotFound) {
			present = false
			break
		}
		if err != nil {
			return false, err
		}
	}
	query := "UPDATE clips SET checked_at = $2 WHERE id = $1"
	if !present {
		query = "UPDATE clips SET checked_at = $2, gone_at = $2 WHERE id = $1"
		log.Printf("vod: clip %s: its source %s/%s is gone", id, broadcast, recording)
	}
	_, err := c.db.Exec(ctx, query, id, h.now())
	return present, err
}

// Sweep checks the clips not checked for a day, at most limit of them, and
// deletes the rows of clips that have been gone for 30 days. controld runs it
// every hour.
func (c *Clips) Sweep(ctx context.Context, limit int) error {
	if c.vod.store == nil {
		return nil
	}
	rows, err := c.db.Query(ctx, `SELECT id, broadcast, recording, renditions FROM clips
		WHERE gone_at IS NULL AND checked_at < $1 ORDER BY checked_at LIMIT $2`, c.vod.now().Add(-checkInSweep), limit)
	if err != nil {
		return err
	}
	type due struct {
		id, broadcast, recording string
		renditions               []clipRendition
	}
	var found []due
	for rows.Next() {
		var d due
		var renditions []byte
		if err := rows.Scan(&d.id, &d.broadcast, &d.recording, &renditions); err != nil {
			rows.Close()
			return err
		}
		if json.Unmarshal(renditions, &d.renditions) == nil && len(d.renditions) > 0 && len(d.renditions[0].Parts) > 0 {
			found = append(found, d)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, d := range found {
		if _, err := c.check(ctx, d.id, d.broadcast, d.recording, d.renditions); err != nil {
			return err
		}
	}
	_, err = c.db.Exec(ctx, "DELETE FROM clips WHERE gone_at < $1", c.vod.now().Add(-goneKept))
	return err
}

// multivariant answers a clip's multivariant playlist, as for a recording.
func (c *Clips) multivariant(w http.ResponseWriter, r *http.Request) {
	_, stored, err := c.load(r.Context(), r.PathValue("id"))
	if err == nil {
		err = c.visible(r, stored)
	}
	if err != nil {
		c.vod.fail(w, r, err)
		return
	}
	var videos []variant
	var audio *variant
	for _, rendition := range stored.renditions {
		v := variant{
			name:    rendition.Name,
			peak:    rendition.Peak,
			average: rendition.Average,
			track:   track{rendition.Codec, rendition.Width, rendition.Height},
		}
		if rendition.Kind == "audio" {
			audio = &v
		} else {
			videos = append(videos, v)
		}
	}
	playlist(w, multivariantPlaylist(videos, audio), false)
}

// media answers a rendition's media playlist: the recording's segments, or
// byte ranges of them, which /api/vods serves.
func (c *Clips) media(w http.ResponseWriter, r *http.Request) {
	clip, stored, err := c.load(r.Context(), r.PathValue("id"))
	if err == nil {
		err = c.visible(r, stored)
	}
	if err != nil {
		c.vod.fail(w, r, err)
		return
	}
	name := r.PathValue("rendition")
	for _, rendition := range stored.renditions {
		if rendition.Name != name {
			continue
		}
		base := "/api/vods/" + clip.Broadcast + "/" + clip.Recording + "/" + name + "/"
		entries := make([]entry, len(rendition.Parts))
		for i, p := range rendition.Parts {
			entries[i] = entry{uri: base + p.URI, init: base + p.Init, seconds: p.Seconds, capture: p.Capture, offset: p.Offset, length: p.Length}
		}
		playlist(w, writeMedia(entries, false), false)
		return
	}
	c.vod.fail(w, r, &httpError{http.StatusNotFound, "no such rendition"})
}

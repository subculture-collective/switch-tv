// Package vod lists finished broadcasts that services/recorder stored, and
// serves each as an HLS VOD playlist over its recorded CMAF segments, which it
// proxies from the bucket. See control/README.md.
package vod

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/subculture-collective/zaal/control/channel"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
	"github.com/subculture-collective/zaal/control/internal/s3"
	"github.com/subculture-collective/zaal/control/session"
)

// Store is the bucket the recorder writes to.
type Store interface {
	Get(ctx context.Context, key string, header http.Header) (*http.Response, error)
	Head(ctx context.Context, key string) (http.Header, error)
	ReadAll(ctx context.Context, key string, limit int64) ([]byte, http.Header, error)
	Folders(ctx context.Context, prefix string) ([]string, error)
}

const (
	// MaxListed is how many of a stream's newest recordings the list looks at.
	MaxListed = 50
	// staleAfter is how long after its index was last written a recording that
	// never got `ended` counts as finished. The recorder rewrites the index once
	// a minute while it records, so this is a recorder that stopped for good
	// before the broadcast ended.
	staleAfter = 5 * time.Minute
	// sourceRendition times the recording for the list.
	sourceRendition = "source"
	indexLimit      = 16 << 20
	initLimit       = 1 << 20
	// How long a read of the bucket is kept: indexes of finished recordings,
	// which do not change, for good; anything else briefly.
	finishedTTL = 24 * time.Hour
	liveTTL     = 10 * time.Second
	maxCached   = 4096
	// liveFresh is how long the index of a recording in progress is reused
	// before the bucket is asked for the segments written since: the most that
	// a playlist can lag behind the recorder. liveKept is how long it is kept
	// to carry on from.
	liveFresh = 2 * time.Second
	liveKept  = staleAfter
	// recentSegment is how recently a live recording's newest segment must
	// have been written for the list to offer it as live: the recorder writes
	// one about every 4 s.
	recentSegment = 30 * time.Second
)

var (
	// The recorder names a recording by the capture time of presentation time
	// zero, such as 20261205T211135.123456Z.
	recordingName = regexp.MustCompile(`^[0-9]{8}T[0-9]{6}(\.[0-9]{1,9})?Z$`)
	renditionName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	segmentName   = regexp.MustCompile(`^(init-[0-9a-f]{1,64}\.mp4|[0-9]{6,9}\.m4s)$`)
)

// Index is a rendition's index.json, as services/recorder/README.md describes it.
type Index struct {
	Broadcast string    `json:"broadcast"`
	Track     string    `json:"track"`
	Kind      string    `json:"kind"`
	Segments  []Segment `json:"segments"`
	Ended     bool      `json:"ended"`
}

// Segment is one CMAF segment of a rendition.
type Segment struct {
	URI       string `json:"uri"`
	Init      string `json:"init"`
	Timescale int64  `json:"timescale"`
	Start     int64  `json:"start"`
	Duration  int64  `json:"duration"`
	// Capture is when the first frame was captured; nil without a clock.
	Capture *time.Time `json:"capture"`
	Bytes   int64      `json:"bytes"`
}

// Recording is one finished broadcast in the list.
type Recording struct {
	ID string `json:"id"`
	// StartedAt is the capture time of the first stored frame, nil if the
	// publisher gave no clock.
	StartedAt *time.Time `json:"started_at"`
	// DurationMS is how long the recording plays.
	DurationMS int64 `json:"duration_ms"`
	// Playlist is the multivariant HLS playlist's path.
	Playlist string `json:"playlist"`
	// Live is set on the recording a live stream is making now, which the list
	// offers only on request. Its playlist grows and has no ENDLIST until the
	// stream ends; DurationMS is how much is stored so far.
	Live bool `json:"live,omitempty"`
	// Views is how many times the finished recording was played (0 without
	// stats), and Title and Category what the stream's channel said when the list or a play
	// first saw the recording. They are left out when the streamer had set none, and for a
	// recording nobody has listed since stats began.
	Views    int    `json:"views"`
	Title    string `json:"title,omitempty"`
	Category string `json:"category,omitempty"`
	// Broadcast names the stream; only a list by category (no broadcast in the request) sets it.
	Broadcast string `json:"broadcast,omitempty"`
}

// categorySlug is the key a category goes by, so that case and spacing do not split one.
var categorySlug = channel.CategorySlug

// Handler serves /api/vods.
type Handler struct {
	store    Store
	prefix   string
	clientIP func(*http.Request) string
	limit    *ratelimit.Limiter
	now      func() time.Time
	stats    *recordingStats

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	value   any
	expires time.Time
}

// New serves the recordings under prefix in store. A nil store answers 503.
func New(store Store, prefix string, clientIP func(*http.Request) string) *Handler {
	return &Handler{
		store:    store,
		prefix:   prefix,
		clientIP: clientIP,
		// Each list may read the bucket up to MaxListed times.
		limit: ratelimit.New(time.Second, 30),
		now:   time.Now,
		cache: map[string]cached{},
	}
}

// NewS3 is New over an S3 bucket.
func NewS3(endpoint, bucket, region, keyID, secret, prefix string, clientIP func(*http.Request) string) (*Handler, error) {
	store, err := s3.New(endpoint, bucket, region, keyID, secret)
	if err != nil {
		return nil, err
	}
	return New(store, prefix, clientIP), nil
}

// Routes adds the endpoints to mux.
func (h *Handler) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/vods", h.list)
	mux.HandleFunc("GET /api/vods/{broadcast}/{recording}/index.m3u8", h.multivariant)
	mux.HandleFunc("GET /api/vods/{broadcast}/{recording}/{rendition}/{file}", h.file)
}

type httpError struct {
	status int
	reason string
}

func (e *httpError) Error() string { return e.reason }

func (h *Handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	var known *httpError
	if !errors.As(err, &known) {
		// The store's errors name keys, never credentials.
		log.Printf("vod: %s: %v", r.URL.Path, err)
		known = &httpError{http.StatusBadGateway, "recordings cannot be read now"}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(known.status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": known.reason})
}

// list answers GET /api/vods?broadcast=NAME with the stream's finished
// recordings, newest first. With live=1 it starts with the recording the
// stream is making now, if it is live. With category=NAME (a name or its slug, any case) it
// keeps the recordings made under that category. With category and no broadcast it lists
// finished recordings of every stream under that category, newest first; see listCategory.
func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		h.fail(w, r, &httpError{http.StatusServiceUnavailable, "recordings are not configured"})
		return
	}
	broadcast := r.URL.Query().Get("broadcast")
	if broadcast == "" && categorySlug(r.URL.Query().Get("category")) != "" {
		h.listCategory(w, r)
		return
	}
	if !session.ValidBroadcast(broadcast) {
		h.fail(w, r, &httpError{http.StatusBadRequest, "broadcast: need a name such as alice.hang"})
		return
	}
	if ok, wait := h.limit.Allow(h.clientIP(r), h.now()); !ok {
		w.Header().Set("Retry-After", fmt.Sprint(int(math.Ceil(wait.Seconds()))))
		h.fail(w, r, &httpError{http.StatusTooManyRequests, "too many requests"})
		return
	}
	names, err := h.recordings(r.Context(), broadcast)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	found := []Recording{}
	for i, id := range names {
		var index *Index
		live := false
		if i == 0 && r.URL.Query().Get("live") == "1" {
			// Only the newest recording can be in progress.
			var p playback
			p, err = h.playback(r.Context(), broadcast, id, sourceRendition)
			index, live = p.index, p.live
			if live && h.now().Sub(p.modified) > recentSegment {
				continue
			}
		} else {
			var finished bool
			index, finished, err = h.index(r.Context(), broadcast, id, sourceRendition)
			if err == nil && (!finished || len(index.Segments) == 0) {
				continue
			}
		}
		var missing *httpError
		if errors.Is(err, s3.ErrNotFound) || (errors.As(err, &missing) && missing.status == http.StatusNotFound) {
			continue
		}
		if err != nil {
			h.fail(w, r, err)
			return
		}
		found = append(found, Recording{
			ID:         id,
			StartedAt:  index.Segments[0].Capture,
			DurationMS: playable(index.Segments).Milliseconds(),
			Playlist:   fmt.Sprintf("/api/vods/%s/%s/index.m3u8", broadcast, id),
			Live:       live,
		})
	}
	if h.stats != nil && len(found) > 0 {
		ids := make([]string, len(found))
		for i, recording := range found {
			ids[i] = recording.ID
		}
		stats, err := h.stats.seen(r.Context(), broadcast, ids)
		if err != nil {
			h.fail(w, r, err)
			return
		}
		for i, recording := range found {
			stat := stats[recording.ID]
			found[i].Views, found[i].Title, found[i].Category = stat.views, stat.title, stat.category
		}
		if want := categorySlug(r.URL.Query().Get("category")); want != "" {
			found = slices.DeleteFunc(found, func(recording Recording) bool {
				return categorySlug(recording.Category) != want
			})
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"recordings": found})
}

// categoryListed is how many recordings a list by category returns.
const categoryListed = 24

// listCategory answers GET /api/vods?category=NAME, with no broadcast: the newest finished
// recordings of any stream that were made under the category (a name or slug, any case), as
// the stats table knows them. Each carries its broadcast.
func (h *Handler) listCategory(w http.ResponseWriter, r *http.Request) {
	if h.stats == nil {
		h.fail(w, r, &httpError{http.StatusServiceUnavailable, "recordings are not configured"})
		return
	}
	category := r.URL.Query().Get("category")
	if len(category) > 128 {
		h.fail(w, r, &httpError{http.StatusBadRequest, "category: too long"})
		return
	}
	if ok, wait := h.limit.Allow(h.clientIP(r), h.now()); !ok {
		w.Header().Set("Retry-After", fmt.Sprint(int(math.Ceil(wait.Seconds()))))
		h.fail(w, r, &httpError{http.StatusTooManyRequests, "too many requests"})
		return
	}
	// Twice the page, so recordings that are live or gone do not leave it short.
	rows, err := h.stats.db.Query(r.Context(), `SELECT broadcast, recording, views, coalesce(title, ''), coalesce(category, '')
		FROM recording_stats
		WHERE regexp_replace(lower(btrim(category)), '[[:space:]-]+', '-', 'g') = $1
		ORDER BY recording DESC, broadcast LIMIT $2`, categorySlug(category), 2*categoryListed)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	defer rows.Close()
	found := []Recording{}
	for rows.Next() && len(found) < categoryListed {
		var recording Recording
		if err := rows.Scan(&recording.Broadcast, &recording.ID, &recording.Views, &recording.Title, &recording.Category); err != nil {
			h.fail(w, r, err)
			return
		}
		index, finished, err := h.index(r.Context(), recording.Broadcast, recording.ID, sourceRendition)
		var missing *httpError
		if errors.Is(err, s3.ErrNotFound) || (errors.As(err, &missing) && missing.status == http.StatusNotFound) {
			continue
		}
		if err != nil {
			h.fail(w, r, err)
			return
		}
		if !finished || len(index.Segments) == 0 {
			continue
		}
		recording.StartedAt = index.Segments[0].Capture
		recording.DurationMS = playable(index.Segments).Milliseconds()
		recording.Playlist = fmt.Sprintf("/api/vods/%s/%s/index.m3u8", recording.Broadcast, recording.ID)
		found = append(found, recording)
	}
	if err := rows.Err(); err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"recordings": found})
}

// recordings names a stream's newest recordings, newest first.
func (h *Handler) recordings(ctx context.Context, broadcast string) ([]string, error) {
	folders, err := h.folders(ctx, h.prefix+broadcast+"/")
	if err != nil {
		return nil, err
	}
	var names []string
	for _, name := range slices.Backward(folders) {
		if recordingName.MatchString(name) {
			names = append(names, name)
		}
		if len(names) == MaxListed {
			break
		}
	}
	return names, nil
}

func (h *Handler) folders(ctx context.Context, prefix string) ([]string, error) {
	key := "folders " + prefix
	if v, ok := h.cached(key); ok {
		return v.([]string), nil
	}
	names, err := h.store.Folders(ctx, prefix)
	if err != nil {
		return nil, err
	}
	h.keep(key, names, liveTTL)
	return names, nil
}

type loadedIndex struct {
	index    *Index
	finished bool
}

// index reads a rendition's index.json, and whether its recording is over.
func (h *Handler) index(ctx context.Context, broadcast, recording, rendition string) (*Index, bool, error) {
	key := h.prefix + broadcast + "/" + recording + "/" + rendition + "/index.json"
	if v, ok := h.cached(key); ok {
		l := v.(loadedIndex)
		return l.index, l.finished, nil
	}
	data, header, err := h.store.ReadAll(ctx, key, indexLimit)
	if err != nil {
		return nil, false, err
	}
	var index Index
	if err := json.Unmarshal(data, &index); err != nil {
		return nil, false, fmt.Errorf("%s: %w", key, err)
	}
	finished := index.Ended
	if modified, err := http.ParseTime(header.Get("Last-Modified")); err == nil && h.now().Sub(modified) > staleAfter {
		finished = true
	}
	ttl := liveTTL
	if finished {
		ttl = finishedTTL
	}
	h.keep(key, loadedIndex{&index, finished}, ttl)
	return &index, finished, nil
}

// finishedIndex is index, refusing a recording that is not over or a
// rendition with no segments.
func (h *Handler) finishedIndex(ctx context.Context, broadcast, recording, rendition string) (*Index, error) {
	index, finished, err := h.index(ctx, broadcast, recording, rendition)
	if errors.Is(err, s3.ErrNotFound) || (err == nil && (!finished || len(index.Segments) == 0)) {
		return nil, &httpError{http.StatusNotFound, "no such finished recording"}
	}
	return index, err
}

// playback is a rendition as a player may fetch it: a finished recording's
// index, or the index of a recording in progress so far.
type playback struct {
	index *Index
	live  bool
	// modified is when a live recording's newest segment was written.
	modified time.Time
}

// playback is finishedIndex, but also reads a recording in progress, from
// its index.json and the segments written since.
func (h *Handler) playback(ctx context.Context, broadcast, recording, rendition string) (playback, error) {
	notFound := &httpError{http.StatusNotFound, "no such recording"}
	index, finished, err := h.index(ctx, broadcast, recording, rendition)
	switch {
	case err == nil && finished:
		if len(index.Segments) == 0 {
			return playback{}, notFound
		}
		return playback{index: index}, nil
	case errors.Is(err, s3.ErrNotFound):
		// The recorder writes the first index.json a minute in: look for the
		// recording's folder before asking after its segments.
		names, err := h.folders(ctx, h.prefix+broadcast+"/")
		if err != nil {
			return playback{}, err
		}
		if !slices.Contains(names, recording) {
			return playback{}, notFound
		}
	case err != nil:
		return playback{}, err
	}
	live, modified, err := h.live(ctx, broadcast, recording, rendition)
	if err != nil {
		return playback{}, err
	}
	if len(live.Segments) == 0 {
		return playback{}, notFound
	}
	return playback{index: live, live: true, modified: modified}, nil
}

type liveEntry struct {
	index    *Index
	modified time.Time
	read     time.Time
}

// live is liveIndex, remembered for liveFresh. When that has passed, it
// carries on from the index it remembered, so that a playlist reload asks the
// bucket about the segments written since and no others.
func (h *Handler) live(ctx context.Context, broadcast, recording, rendition string) (*Index, time.Time, error) {
	key := "live " + h.prefix + broadcast + "/" + recording + "/" + rendition
	var known liveEntry
	if v, ok := h.cached(key); ok {
		known = v.(liveEntry)
		if h.now().Sub(known.read) < liveFresh {
			return known.index, known.modified, nil
		}
	}
	index, modified, err := h.liveIndex(ctx, broadcast, recording, rendition, known.index, known.modified)
	if err != nil {
		return nil, time.Time{}, err
	}
	h.keep(key, liveEntry{index, modified, h.now()}, liveKept)
	return index, modified, nil
}

// liveIndex reads a rendition of a recording in progress: its index.json,
// which the recorder rewrites once a minute, and then the metadata of each
// segment written since, as the recorder itself does when it restarts. With
// known (and the modified time it came with), it carries on from there. It
// never changes known, which may be shared. modified is when the newest
// segment was written.
func (h *Handler) liveIndex(ctx context.Context, broadcast, recording, rendition string, known *Index, modified time.Time) (*Index, time.Time, error) {
	index := known
	if index == nil {
		read, _, err := h.index(ctx, broadcast, recording, rendition)
		switch {
		case errors.Is(err, s3.ErrNotFound):
			read = &Index{}
		case err != nil:
			return nil, time.Time{}, err
		}
		index = &Index{Kind: read.Kind, Segments: read.Segments}
		if index.Kind == "" {
			index.Kind = "video"
			if rendition == "audio" {
				index.Kind = "audio"
			}
		}
	}
	folder := h.prefix + broadcast + "/" + recording + "/" + rendition + "/"
	// Segments are added to a copy: a slice with no spare room is copied by append.
	segments := slices.Clip(index.Segments)
	for {
		uri := fmt.Sprintf("%06d.m4s", len(segments)+1)
		header, err := h.store.Head(ctx, folder+uri)
		if errors.Is(err, s3.ErrNotFound) {
			break
		}
		if err != nil {
			return nil, time.Time{}, err
		}
		s, ok := segmentFromMeta(uri, header)
		if !ok {
			return nil, time.Time{}, fmt.Errorf("%s%s: unreadable metadata", folder, uri)
		}
		segments = append(segments, s)
		modified, _ = http.ParseTime(header.Get("Last-Modified"))
	}
	if len(segments) > len(index.Segments) {
		index = &Index{Kind: index.Kind, Segments: segments}
	}
	if modified.IsZero() && len(segments) > 0 {
		header, err := h.store.Head(ctx, folder+segments[len(segments)-1].URI)
		if err != nil && !errors.Is(err, s3.ErrNotFound) {
			return nil, time.Time{}, err
		}
		if header != nil {
			modified, _ = http.ParseTime(header.Get("Last-Modified"))
		}
	}
	return index, modified, nil
}

// segmentFromMeta reads a segment's x-amz-meta-* values, which the recorder
// sets as it sets the index's fields.
func segmentFromMeta(uri string, header http.Header) (Segment, bool) {
	number := func(name string) (int64, bool) {
		n, err := strconv.ParseInt(header.Get("X-Amz-Meta-"+name), 10, 64)
		return n, err == nil
	}
	s := Segment{URI: uri, Init: header.Get("X-Amz-Meta-Init")}
	var ok [4]bool
	s.Timescale, ok[0] = number("Timescale")
	s.Start, ok[1] = number("Start")
	s.Duration, ok[2] = number("Duration")
	s.Bytes, ok[3] = number("Bytes")
	if capture, err := time.Parse(time.RFC3339Nano, header.Get("X-Amz-Meta-Capture")); err == nil {
		s.Capture = &capture
	}
	return s, ok == [4]bool{true, true, true, true} && segmentName.MatchString(s.Init)
}

func (h *Handler) initTrack(ctx context.Context, broadcast, recording, rendition, init string) (track, error) {
	i, err := h.readInitSegment(ctx, broadcast, recording, rendition, init)
	return i.track, err
}

type initInfo struct {
	track
	defaults
}

func (h *Handler) readInitSegment(ctx context.Context, broadcast, recording, rendition, init string) (initInfo, error) {
	key := h.prefix + broadcast + "/" + recording + "/" + rendition + "/" + init
	if v, ok := h.cached(key); ok {
		return v.(initInfo), nil
	}
	data, _, err := h.store.ReadAll(ctx, key, initLimit)
	if err != nil {
		return initInfo{}, err
	}
	i := initInfo{readInit(data), readDefaults(data)}
	// Named by its content, so it never changes.
	h.keep(key, i, finishedTTL)
	return i, nil
}

func (h *Handler) cached(key string) (any, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.cache[key]
	if !ok || h.now().After(c.expires) {
		return nil, false
	}
	return c.value, true
}

func (h *Handler) keep(key string, value any, ttl time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now()
	if len(h.cache) >= maxCached {
		for k, c := range h.cache {
			if now.After(c.expires) {
				delete(h.cache, k)
			}
		}
		// Still full: start again rather than track use.
		if len(h.cache) >= maxCached {
			clear(h.cache)
		}
	}
	h.cache[key] = cached{value, now.Add(ttl)}
}

// pathParts checks the names in a request's path.
func pathParts(r *http.Request) (broadcast, recording string, err error) {
	broadcast, recording = r.PathValue("broadcast"), r.PathValue("recording")
	if !session.ValidBroadcast(broadcast) || !recordingName.MatchString(recording) {
		return "", "", &httpError{http.StatusNotFound, "no such recording"}
	}
	return broadcast, recording, nil
}

// multivariant lists every rendition of a recording: the video ones
// as variants, best first, and the sound as their audio group.
func (h *Handler) multivariant(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		h.fail(w, r, &httpError{http.StatusServiceUnavailable, "recordings are not configured"})
		return
	}
	broadcast, recording, err := pathParts(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	ctx := r.Context()
	source, err := h.playback(ctx, broadcast, recording, sourceRendition)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	// A recording in progress is watched live or rewound, not counted.
	if h.stats != nil && !source.live {
		if err := h.stats.view(ctx, broadcast, recording); err != nil {
			log.Printf("vod: count a view of %s/%s: %v", broadcast, recording, err)
		}
	}
	names, err := h.folders(ctx, h.prefix+broadcast+"/"+recording+"/")
	if err != nil {
		h.fail(w, r, err)
		return
	}
	var videos []variant
	var audio *variant
	for _, name := range names {
		if !renditionName.MatchString(name) {
			continue
		}
		p, err := h.playback(ctx, broadcast, recording, name)
		var missing *httpError
		if errors.As(err, &missing) {
			continue
		}
		if err != nil {
			h.fail(w, r, err)
			return
		}
		index := p.index
		v := variant{name: name, peak: peakBitrate(index.Segments), average: averageBitrate(index.Segments)}
		if v.track, err = h.initTrack(ctx, broadcast, recording, name, index.Segments[0].Init); err != nil {
			h.fail(w, r, err)
			return
		}
		switch {
		case index.Kind == "video":
			videos = append(videos, v)
		case index.Kind == "audio" && audio == nil:
			audio = &v
		}
	}
	if len(videos) == 0 {
		h.fail(w, r, &httpError{http.StatusNotFound, "no such recording"})
		return
	}
	playlist(w, multivariantPlaylist(videos, audio), source.live)
}

// sortVariants puts the source first, so players start on it, then the rungs
// from the top.
func sortVariants(videos []variant) {
	slices.SortStableFunc(videos, func(a, b variant) int {
		if (a.name == sourceRendition) != (b.name == sourceRendition) {
			if a.name == sourceRendition {
				return -1
			}
			return 1
		}
		return b.height - a.height
	})
}

type variant struct {
	name          string
	peak, average int64
	track
}

func multivariantPlaylist(videos []variant, audio *variant) string {
	sortVariants(videos)
	var b strings.Builder
	b.WriteString("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n")
	if audio != nil {
		fmt.Fprintf(&b, "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"%s\",DEFAULT=YES,AUTOSELECT=YES,URI=\"%s/index.m3u8\"\n", audio.name, audio.name)
	}
	for _, v := range videos {
		peak, average := v.peak, v.average
		codecs := v.codec
		if audio != nil {
			peak += audio.peak
			average += audio.average
			if codecs != "" && audio.codec != "" {
				codecs += "," + audio.codec
			} else {
				codecs = ""
			}
		}
		fmt.Fprintf(&b, "#EXT-X-STREAM-INF:BANDWIDTH=%d,AVERAGE-BANDWIDTH=%d", max(peak, 1), max(average, 1))
		if codecs != "" {
			fmt.Fprintf(&b, ",CODECS=\"%s\"", codecs)
		}
		if v.width > 0 && v.height > 0 {
			fmt.Fprintf(&b, ",RESOLUTION=%dx%d", v.width, v.height)
		}
		fmt.Fprintf(&b, ",NAME=\"%s\"", v.name)
		if audio != nil {
			b.WriteString(",AUDIO=\"audio\"")
		}
		fmt.Fprintf(&b, "\n%s/index.m3u8\n", v.name)
	}
	return b.String()
}

// file serves a rendition's media playlist, or proxies one of its segments.
func (h *Handler) file(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		h.fail(w, r, &httpError{http.StatusServiceUnavailable, "recordings are not configured"})
		return
	}
	broadcast, recording, err := pathParts(r)
	rendition, file := r.PathValue("rendition"), r.PathValue("file")
	if err == nil && (!renditionName.MatchString(rendition) || (file != "index.m3u8" && !segmentName.MatchString(file))) {
		err = &httpError{http.StatusNotFound, "no such file"}
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if file == "index.m3u8" {
		p, err := h.playback(r.Context(), broadcast, recording, rendition)
		if err != nil {
			h.fail(w, r, err)
			return
		}
		playlist(w, mediaPlaylist(p.index.Segments, p.live), p.live)
		return
	}
	h.proxy(w, r, h.prefix+broadcast+"/"+recording+"/"+rendition+"/"+file)
}

// proxy streams an object from the bucket, passing a Range through.
func (h *Handler) proxy(w http.ResponseWriter, r *http.Request, key string) {
	header := http.Header{}
	if rng := r.Header.Get("Range"); rng != "" {
		header.Set("Range", rng)
	}
	resp, err := h.store.Get(r.Context(), key, header)
	if errors.Is(err, s3.ErrNotFound) {
		err = &httpError{http.StatusNotFound, "no such file"}
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	defer resp.Body.Close()
	for _, name := range []string{"Content-Length", "Content-Range", "ETag", "Last-Modified"} {
		if v := resp.Header.Get(name); v != "" {
			w.Header().Set(name, v)
		}
	}
	contentType := "video/iso.segment"
	if strings.HasSuffix(key, ".mp4") {
		contentType = "video/mp4"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Accept-Ranges", "bytes")
	// A segment's bytes never change: the recorder numbers segments onwards and
	// names initialization segments by their content.
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.WriteHeader(resp.StatusCode)
	if _, err := io.Copy(w, resp.Body); err != nil && r.Context().Err() == nil {
		log.Printf("vod: copy %s: %v", key, err)
	}
}

// playlist answers with a playlist body. A live one is reloaded about every
// target duration, and is not kept longer than controld keeps its index.
func playlist(w http.ResponseWriter, body string, live bool) {
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	if live {
		w.Header().Set("Cache-Control", "public, max-age=1")
	} else {
		// A finished recording's playlists do not change.
		w.Header().Set("Cache-Control", "public, max-age=300")
	}
	_, _ = io.WriteString(w, body)
}

// seconds is a segment's length in the playlist: up to the start of the next
// one, so that a gap the recorder left (a restart) stays in the timeline and
// the playlist's position plus the first segment's capture time is the
// capture time of the picture throughout.
func seconds(segments []Segment, i int) float64 {
	s := segments[i]
	if s.Timescale <= 0 {
		return 0
	}
	length := float64(s.Duration) / float64(s.Timescale)
	if i+1 < len(segments) {
		next := segments[i+1]
		if next.Timescale == s.Timescale && next.Start > s.Start+s.Duration {
			length = float64(next.Start-s.Start) / float64(s.Timescale)
		}
	}
	return length
}

// playable is how long a rendition plays.
func playable(segments []Segment) time.Duration {
	var total float64
	for i := range segments {
		total += seconds(segments, i)
	}
	return time.Duration(total * float64(time.Second))
}

func mediaPlaylist(segments []Segment, live bool) string {
	entries := make([]entry, len(segments))
	for i, s := range segments {
		entries[i] = entry{uri: s.URI, init: s.Init, seconds: seconds(segments, i), capture: s.Capture}
	}
	return writeMedia(entries, live)
}

// entry is one segment of a media playlist, or a byte range of one.
type entry struct {
	uri, init string
	seconds   float64
	capture   *time.Time
	// offset and length are the range; a zero length is the whole segment.
	offset, length int64
}

// writeMedia writes a media playlist. A live one is an EVENT playlist, which
// only grows, and has no ENDLIST for the player to stop reloading at.
func writeMedia(entries []entry, live bool) string {
	target := 1.0
	for _, e := range entries {
		target = max(target, math.Ceil(e.seconds))
	}
	var b strings.Builder
	kind := "VOD"
	if live {
		kind = "EVENT"
	}
	fmt.Fprintf(&b, "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:%d\n#EXT-X-PLAYLIST-TYPE:%s\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n", int(target), kind)
	init := ""
	for _, e := range entries {
		if e.init != init {
			if init != "" {
				b.WriteString("#EXT-X-DISCONTINUITY\n")
			}
			init = e.init
			fmt.Fprintf(&b, "#EXT-X-MAP:URI=\"%s\"\n", e.init)
		}
		if e.capture != nil {
			fmt.Fprintf(&b, "#EXT-X-PROGRAM-DATE-TIME:%s\n", e.capture.UTC().Format("2006-01-02T15:04:05.000Z"))
		}
		fmt.Fprintf(&b, "#EXTINF:%.5f,\n", e.seconds)
		if e.length > 0 {
			fmt.Fprintf(&b, "#EXT-X-BYTERANGE:%d@%d\n", e.length, e.offset)
		}
		fmt.Fprintf(&b, "%s\n", e.uri)
	}
	if !live {
		b.WriteString("#EXT-X-ENDLIST\n")
	}
	return b.String()
}

// peakBitrate is the highest of the segments' bitrates, in bits a second.
func peakBitrate(segments []Segment) int64 {
	var peak float64
	for _, s := range segments {
		if s.Timescale > 0 && s.Duration > 0 {
			peak = max(peak, float64(s.Bytes*8)*float64(s.Timescale)/float64(s.Duration))
		}
	}
	return int64(math.Ceil(peak))
}

func averageBitrate(segments []Segment) int64 {
	var bits, secs float64
	for _, s := range segments {
		if s.Timescale > 0 {
			bits += float64(s.Bytes * 8)
			secs += float64(s.Duration) / float64(s.Timescale)
		}
	}
	if secs == 0 {
		return 0
	}
	return int64(math.Ceil(bits / secs))
}

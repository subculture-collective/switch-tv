package vod

import (
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/subculture-collective/zaal/control/session"
)

const (
	defaultClipList = 20
	maxClipList     = 100
	// maxCategory bounds the category filter, which is free text.
	maxCategory = 128
	// maxClipChannels bounds how many channels one list may name.
	maxClipChannels = 100
)

// clipWindows maps the window parameter to how far back it reaches; "all" is
// no limit.
var clipWindows = map[string]time.Duration{
	"24h": 24 * time.Hour,
	"7d":  7 * 24 * time.Hour,
	"30d": 30 * 24 * time.Hour,
	"all": 0,
}

// clipList is what GET /api/clips answers.
type clipList struct {
	Clips []Clip `json:"clips"`
}

// list answers GET /api/clips: clips of some channels or a category, newest or
// most viewed, made within a time window. Clips whose recording is gone or that
// a report hid are left out.
func (c *Clips) list(w http.ResponseWriter, r *http.Request) {
	h := c.vod
	q := r.URL.Query()
	category := q.Get("category")
	// No channel, or an empty one, is every channel.
	var channels []string
	for _, channel := range q["channel"] {
		if channel != "" {
			channels = append(channels, channel)
		}
	}
	window, sort := q.Get("window"), q.Get("sort")
	if window == "" {
		window = "all"
	}
	if sort == "" {
		sort = "recent"
	}
	limit, offset := defaultClipList, 0
	var err error
	span, knownWindow := clipWindows[window]
	switch {
	case len(channels) > maxClipChannels:
		err = &httpError{http.StatusBadRequest, "channel: need at most " + strconv.Itoa(maxClipChannels)}
	case slices.ContainsFunc(channels, func(name string) bool { return !session.ValidBroadcast(name) }):
		err = &httpError{http.StatusBadRequest, "channel: need a name such as alice.hang"}
	case len(category) > maxCategory:
		err = &httpError{http.StatusBadRequest, "category: too long"}
	case !knownWindow:
		err = &httpError{http.StatusBadRequest, "window: need 24h, 7d, 30d or all"}
	case sort != "top" && sort != "recent":
		err = &httpError{http.StatusBadRequest, "sort: need top or recent"}
	}
	if err == nil && q.Has("limit") {
		if limit, err = strconv.Atoi(q.Get("limit")); err != nil || limit < 1 || limit > maxClipList {
			err = &httpError{http.StatusBadRequest, "limit: need 1 to " + strconv.Itoa(maxClipList)}
		}
	}
	if err == nil && q.Has("offset") {
		if offset, err = strconv.Atoi(q.Get("offset")); err != nil || offset < 0 {
			err = &httpError{http.StatusBadRequest, "offset: need 0 or more"}
		}
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	var since *time.Time
	if span > 0 {
		t := h.now().Add(-span)
		since = &t
	}
	order := "c.created_at DESC, c.id"
	if sort == "top" {
		order = "c.views DESC, c.created_at DESC, c.id"
	}
	rows, err := c.db.Query(r.Context(), `SELECT c.id, c.broadcast, c.recording, u.name, c.started_at, c.duration_ms,
		c.created_at, c.views, c.category, c.title FROM clips c JOIN users u ON u.id = c.user_id
		WHERE c.gone_at IS NULL AND c.hidden_at IS NULL
		AND ($1::text[] IS NULL OR c.broadcast = ANY($1)) AND ($2 = '' OR regexp_replace(lower(btrim(c.category)), '[[:space:]-]+', '-', 'g') = $2)
		AND ($3::timestamptz IS NULL OR c.created_at >= $3)
		ORDER BY `+order+` LIMIT $4 OFFSET $5`, channels, categorySlug(category), since, limit, offset)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	defer rows.Close()
	list := clipList{Clips: []Clip{}}
	for rows.Next() {
		var clip Clip
		var cat *string
		if err := rows.Scan(&clip.ID, &clip.Broadcast, &clip.Recording, &clip.By, &clip.StartedAt, &clip.DurationMS,
			&clip.CreatedAt, &clip.Views, &cat, &clip.Title); err != nil {
			h.fail(w, r, err)
			return
		}
		if cat != nil {
			clip.Category = *cat
		}
		clip.Playlist = "/api/clips/" + clip.ID + "/index.m3u8"
		clip.Page = "/clip.html?id=" + clip.ID
		list.Clips = append(list.Clips, clip)
	}
	if err := rows.Err(); err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(list)
}

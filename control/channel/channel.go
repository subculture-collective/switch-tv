// Package channel keeps what a streamer says about their stream and channel:
// the stream's title, category, tags, language and mature flag, and the
// channel's avatar, about text, links and panels. The watch page shows them and
// the directory lists the stream's part. See control/README.md.
package channel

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
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"github.com/pressly/goose/v3/lock"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

// Limits on what a streamer may save.
const (
	MaxTitle    = 140
	MaxCategory = 50
	MaxTags     = 10
	MaxTag      = 25
	MaxAbout    = 1000
	MaxLinks    = 5
	MaxLabel    = 40
	MaxPanels   = 10
	MaxPanelTxt = 1000
	MaxURL      = 500
	maxBody     = 64 << 10
)

var (
	channelPattern = regexp.MustCompile(`^[a-z0-9_]{3,25}$`)
	// Letters and digits, as Twitch's tags; no spaces.
	tagPattern = regexp.MustCompile(`^[\p{L}\p{N}]+$`)
	// An ISO 639-1 or 639-3 code.
	languagePattern = regexp.MustCompile(`^[a-z]{2,3}$`)
)

//go:embed migrations/*.sql
var migrations embed.FS

// Migrate brings the channel table up to date. It has its own version table and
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
	store, err := database.NewStore(database.DialectPostgres, "channel_db_version")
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
		return fmt.Errorf("migrate channel: %w", err)
	}
	return nil
}

// Stream is what the directory lists about a live stream.
type Stream struct {
	Title    string   `json:"title"`
	Category string   `json:"category"`
	Tags     []string `json:"tags"`
	// An ISO 639 language code, or empty.
	Language string `json:"language"`
	// Mature is the streamer's own flag that the stream is for adults.
	Mature bool `json:"mature"`
}

// CategorySlug is the key a category goes by: lower case, with each run of spaces or hyphens
// as one hyphen. "Just  Chatting", "just chatting" and "just-chatting" are one category.
// It is empty for no category.
func CategorySlug(category string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.ReplaceAll(category, "-", " ")), "-"))
}

// Link is one of the channel's links.
type Link struct {
	Label string `json:"label"`
	URL   string `json:"url"`
}

// Panel is a block of the channel's about section: a title, plain text, an
// image and a link, any of which may be empty.
type Panel struct {
	Title    string `json:"title"`
	Text     string `json:"text"`
	ImageURL string `json:"image_url"`
	LinkURL  string `json:"link_url"`
}

// Info is everything the streamer says about their stream and channel.
type Info struct {
	Stream
	AvatarURL string  `json:"avatar_url"`
	About     string  `json:"about"`
	Links     []Link  `json:"links"`
	Panels    []Panel `json:"panels"`
}

// Handler serves the channel info endpoints.
type Handler struct {
	db *pgxpool.Pool
	// user returns the user signed in on the request, or nil.
	user  func(*http.Request) (*auth.User, error)
	limit *ratelimit.Limiter
	now   func() time.Time
}

// New serves the channel info kept in db.
func New(db *pgxpool.Pool, user func(*http.Request) (*auth.User, error)) *Handler {
	return &Handler{
		db:   db,
		user: user,
		// Ten saves at once, then one every 3 s, per user.
		limit: ratelimit.New(3*time.Second, 10),
		now:   time.Now,
	}
}

// Routes adds the endpoints to mux.
func (h *Handler) Routes(mux *http.ServeMux) {
	// Saving changes state, so it refuses requests from other sites, as control/auth does.
	protect := http.NewCrossOriginProtection()
	mux.HandleFunc("GET /api/channels/{channel}/info", h.get)
	mux.Handle("PUT /api/channels/{channel}/info", protect.Handler(http.HandlerFunc(h.put)))
}

type httpError struct {
	status  int
	message string
}

func (e *httpError) Error() string { return e.message }

func badRequest(format string, args ...any) error {
	return &httpError{http.StatusBadRequest, fmt.Sprintf(format, args...)}
}

func (h *Handler) fail(w http.ResponseWriter, err error) {
	if e, ok := errors.AsType[*httpError](err); ok {
		writeJSON(w, e.status, map[string]string{"error": e.message})
		return
	}
	log.Printf("channel: %v", err)
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "something went wrong; try again"})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

var errNoChannel = &httpError{http.StatusNotFound, "no such channel"}

// channel returns the ID of the account whose channel is name: a streamer or
// admin whose display name is name in lower case.
func (h *Handler) channel(ctx context.Context, name string) (string, error) {
	if !channelPattern.MatchString(name) {
		return "", errNoChannel
	}
	var id string
	err := h.db.QueryRow(ctx,
		"SELECT id FROM users WHERE lower(name) = $1 AND role IN ('streamer', 'admin')", name).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNoChannel
	}
	return id, err
}

const infoColumns = "title, category, tags, language, mature, avatar_url, about, links, panels"

func scanInfo(row pgx.Row) (Info, error) {
	var info Info
	var links, panels []byte
	err := row.Scan(&info.Title, &info.Category, &info.Tags, &info.Language, &info.Mature,
		&info.AvatarURL, &info.About, &links, &panels)
	if err == nil {
		err = json.Unmarshal(links, &info.Links)
	}
	if err == nil {
		err = json.Unmarshal(panels, &info.Panels)
	}
	return info.filled(), err
}

// filled gives the lists of an empty Info empty values, so they encode as [].
func (info Info) filled() Info {
	if info.Tags == nil {
		info.Tags = []string{}
	}
	if info.Links == nil {
		info.Links = []Link{}
	}
	if info.Panels == nil {
		info.Panels = []Panel{}
	}
	return info
}

func (h *Handler) get(w http.ResponseWriter, r *http.Request) {
	id, err := h.channel(r.Context(), r.PathValue("channel"))
	if err != nil {
		h.fail(w, err)
		return
	}
	info, err := scanInfo(h.db.QueryRow(r.Context(), "SELECT "+infoColumns+" FROM channel_info WHERE user_id = $1", id))
	if errors.Is(err, pgx.ErrNoRows) {
		info, err = Info{}.filled(), nil
	}
	if err != nil {
		h.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (h *Handler) put(w http.ResponseWriter, r *http.Request) {
	u, err := h.user(r)
	if err != nil {
		h.fail(w, err)
		return
	}
	if u == nil {
		h.fail(w, &httpError{http.StatusUnauthorized, "sign in first"})
		return
	}
	channel := r.PathValue("channel")
	id, err := h.channel(r.Context(), channel)
	if err != nil {
		h.fail(w, err)
		return
	}
	if u.ID != id && u.Role != auth.Admin {
		h.fail(w, &httpError{http.StatusForbidden, "only the channel's streamer or an admin may change it"})
		return
	}
	if ok, wait := h.limit.Allow(u.ID, h.now()); !ok {
		h.fail(w, &httpError{http.StatusTooManyRequests, fmt.Sprintf("too many changes; wait %d s", int(math.Ceil(wait.Seconds())))})
		return
	}
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		h.fail(w, &httpError{http.StatusUnsupportedMediaType, "send application/json"})
		return
	}
	var info Info
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody)).Decode(&info); err != nil {
		h.fail(w, badRequest("invalid JSON body"))
		return
	}
	info, err = Check(info)
	if err != nil {
		h.fail(w, err)
		return
	}
	links, _ := json.Marshal(info.Links)
	panels, _ := json.Marshal(info.Panels)
	_, err = h.db.Exec(r.Context(), `
		INSERT INTO channel_info (user_id, `+infoColumns+`, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
		ON CONFLICT (user_id) DO UPDATE SET
			title = EXCLUDED.title, category = EXCLUDED.category, tags = EXCLUDED.tags,
			language = EXCLUDED.language, mature = EXCLUDED.mature, avatar_url = EXCLUDED.avatar_url,
			about = EXCLUDED.about, links = EXCLUDED.links, panels = EXCLUDED.panels, updated_at = now()`,
		id, info.Title, info.Category, info.Tags, info.Language, info.Mature, info.AvatarURL, info.About, links, panels)
	if err != nil {
		h.fail(w, err)
		return
	}
	log.Printf("channel: user %s changed the info of channel %s", u.ID, channel)
	writeJSON(w, http.StatusOK, info)
}

// Check returns info tidied (spaces trimmed, tags without repeats, empty links
// and panels dropped), or a 400 error naming the first field that breaks a rule.
func Check(info Info) (Info, error) {
	var err error
	check := func(field string, value *string, limit int, multiline bool) {
		if err == nil {
			*value, err = text(field, *value, limit, multiline)
		}
	}
	check("title", &info.Title, MaxTitle, false)
	check("category", &info.Category, MaxCategory, false)
	check("about", &info.About, MaxAbout, true)
	if err != nil {
		return Info{}, err
	}
	if info.Language != "" && !languagePattern.MatchString(info.Language) {
		return Info{}, badRequest("language: a two- or three-letter ISO 639 code in lower case")
	}
	if info.AvatarURL, err = link("avatar_url", info.AvatarURL, true); err != nil {
		return Info{}, err
	}

	tags := []string{}
	seen := map[string]bool{}
	for _, tag := range info.Tags {
		tag = strings.TrimSpace(tag)
		if tag == "" {
			continue
		}
		if utf8.RuneCountInString(tag) > MaxTag || !tagPattern.MatchString(tag) {
			return Info{}, badRequest("tags: each 1 to %d letters or digits, without spaces; %q is not", MaxTag, tag)
		}
		if key := strings.ToLower(tag); !seen[key] {
			seen[key] = true
			tags = append(tags, tag)
		}
	}
	if len(tags) > MaxTags {
		return Info{}, badRequest("tags: at most %d", MaxTags)
	}
	info.Tags = tags

	links := []Link{}
	for _, l := range info.Links {
		check("links: label", &l.Label, MaxLabel, false)
		if err == nil {
			l.URL, err = link("links: url", l.URL, false)
		}
		if err != nil {
			return Info{}, err
		}
		if l.Label == "" && l.URL == "" {
			continue
		}
		if l.URL == "" {
			return Info{}, badRequest("links: %q needs a URL", l.Label)
		}
		if l.Label == "" {
			l.Label = l.URL
		}
		links = append(links, l)
	}
	if len(links) > MaxLinks {
		return Info{}, badRequest("links: at most %d", MaxLinks)
	}
	info.Links = links

	panels := []Panel{}
	for _, p := range info.Panels {
		check("panels: title", &p.Title, MaxLabel, false)
		check("panels: text", &p.Text, MaxPanelTxt, true)
		if err == nil {
			p.ImageURL, err = link("panels: image_url", p.ImageURL, true)
		}
		if err == nil {
			p.LinkURL, err = link("panels: link_url", p.LinkURL, false)
		}
		if err != nil {
			return Info{}, err
		}
		if p.Title == "" && p.Text == "" && p.ImageURL == "" {
			if p.LinkURL != "" {
				return Info{}, badRequest("panels: a panel with a link needs a title, text or an image")
			}
			continue
		}
		panels = append(panels, p)
	}
	if len(panels) > MaxPanels {
		return Info{}, badRequest("panels: at most %d", MaxPanels)
	}
	info.Panels = panels
	return info, nil
}

// text trims value and checks its length and characters: no control characters,
// and no line breaks unless multiline.
func text(field, value string, limit int, multiline bool) (string, error) {
	value = strings.TrimSpace(value)
	if !utf8.ValidString(value) {
		return "", badRequest("%s: not valid UTF-8", field)
	}
	if n := utf8.RuneCountInString(value); n > limit {
		return "", badRequest("%s: at most %d characters; this has %d", field, limit, n)
	}
	for _, c := range value {
		if unicode.IsControl(c) && !(multiline && (c == '\n' || c == '\r' || c == '\t')) {
			if multiline {
				return "", badRequest("%s: no control characters", field)
			}
			return "", badRequest("%s: one line, without control characters", field)
		}
	}
	return value, nil
}

// link checks an absolute https URL, or for a link that is not an image, http
// too. Images must be https, as the site is, or browsers block them.
func link(field, value string, image bool) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", nil
	}
	want := "an https:// or http:// URL"
	if image {
		want = "an https:// URL"
	}
	u, err := url.Parse(value)
	if err != nil || len(value) > MaxURL || u.Host == "" || u.User != nil ||
		!(u.Scheme == "https" || (u.Scheme == "http" && !image)) {
		return "", badRequest("%s: %s of at most %d characters", field, want, MaxURL)
	}
	return value, nil
}

// Streams returns the stream info of each of broadcasts that is a channel with
// info saved, keyed by broadcast (`<channel>.hang`). For the directory.
func Streams(ctx context.Context, db *pgxpool.Pool, broadcasts []string) (map[string]Stream, error) {
	var names []string
	for _, broadcast := range broadcasts {
		if name, ok := strings.CutSuffix(broadcast, ".hang"); ok {
			names = append(names, name)
		}
	}
	streams := map[string]Stream{}
	if len(names) == 0 {
		return streams, nil
	}
	rows, err := db.Query(ctx, `
		SELECT lower(u.name), c.title, c.category, c.tags, c.language, c.mature
		FROM channel_info c JOIN users u ON u.id = c.user_id
		WHERE lower(u.name) = ANY($1)`, names)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var s Stream
		if err := rows.Scan(&name, &s.Title, &s.Category, &s.Tags, &s.Language, &s.Mature); err != nil {
			return nil, err
		}
		streams[auth.Broadcast(name)] = s
	}
	return streams, rows.Err()
}

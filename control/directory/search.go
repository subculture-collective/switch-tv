package directory

import (
	"context"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

const (
	// maxQuery is the longest query read, in characters; more is cut off.
	maxQuery = 64
	// A group answers at most defaultLimit matches, or what ?limit= asks for up
	// to maxLimit. Suggestions are always at most maxSuggestions.
	defaultLimit   = 10
	maxLimit       = 25
	maxSuggestions = 5
	// searchTimeout is how long the database has to answer one search.
	searchTimeout = 3 * time.Second
)

// Querier is the part of a Postgres pool that search reads with.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// ChannelMatch is a channel that matches a search. Live is whether the relay
// announces it now; Viewers is its approximate count, 0 when it is not live.
type ChannelMatch struct {
	Name      string `json:"name"`
	Broadcast string `json:"broadcast"`
	Live      bool   `json:"live"`
	Viewers   int    `json:"viewers"`
}

// ClipMatch is a clip of a matching channel, or made by a matching viewer.
type ClipMatch struct {
	ID         string    `json:"id"`
	Broadcast  string    `json:"broadcast"`
	By         string    `json:"by"`
	DurationMS int64     `json:"duration_ms"`
	CreatedAt  time.Time `json:"created_at"`
	Page       string    `json:"page"`
}

// CategoryMatch is a category that matches a search.
type CategoryMatch struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// SearchResult is what GET /api/search answers. Every list is present, empty
// when nothing matches. A query of one character fills Suggestions only.
type SearchResult struct {
	Query       string          `json:"query"`
	Suggestions []string        `json:"suggestions"`
	Channels    []ChannelMatch  `json:"channels"`
	Live        []Channel       `json:"live"`
	Categories  []CategoryMatch `json:"categories"`
	Clips       []ClipMatch     `json:"clips"`
}

func emptyResult(query string) SearchResult {
	return SearchResult{Query: query, Suggestions: []string{}, Channels: []ChannelMatch{}, Live: []Channel{}, Categories: []CategoryMatch{}, Clips: []ClipMatch{}}
}

// search answers GET /api/search?q=&limit=. Matching ignores case and finds
// the query anywhere in a name; names that start with it come first.
//
//   - An empty or blank query answers 200 with every list empty.
//   - One character answers suggestions only: channel names that start with it,
//     from one small query. The other groups are empty.
//   - Two or more answer every group, each cut to limit matches.
func (d *Directory) search(w http.ResponseWriter, r *http.Request) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	if utf8.RuneCountInString(query) > maxQuery {
		query = string([]rune(query)[:maxQuery])
	}
	result := emptyResult(query)
	if query == "" {
		writeJSON(w, http.StatusOK, result)
		return
	}
	if ok, wait := d.searchLimit.Allow(d.cfg.ClientIP(r), d.now()); !ok {
		w.Header().Set("Retry-After", strconv.Itoa(int(wait/time.Second)+1))
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "too many searches; wait a little"})
		return
	}
	limit := defaultLimit
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 {
		limit = min(n, maxLimit)
	}
	needle := strings.ToLower(query)
	ctx, cancel := context.WithTimeout(r.Context(), searchTimeout)
	defer cancel()

	var err error
	if utf8.RuneCountInString(needle) == 1 {
		result.Suggestions, err = d.suggest(ctx, needle)
	} else {
		err = d.fill(ctx, &result, needle, limit)
	}
	if err != nil {
		log.Printf("directory: search: %v", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "cannot search now; try again"})
		return
	}
	writeJSON(w, http.StatusOK, result)
}

// channelsFrom selects the users that have a channel (see auth.Service.ChannelNames)
// whose name contains the query.
const channelsFrom = "FROM users WHERE role IN ('streamer', 'admin') AND strpos(lower(name), $1) > 0"

// suggest returns the names of channels that start with needle.
func (d *Directory) suggest(ctx context.Context, needle string) ([]string, error) {
	rows, err := d.cfg.DB.Query(ctx,
		"SELECT name FROM users WHERE role IN ('streamer', 'admin') AND starts_with(lower(name), $1) ORDER BY lower(name) LIMIT $2",
		needle, maxSuggestions)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}

// fill adds channels, live streams, categories and clips matching needle.
func (d *Directory) fill(ctx context.Context, result *SearchResult, needle string, limit int) error {
	// What is live is a shared reading that may fail when the relay is down;
	// search then still finds channels and clips, with none of them live.
	live, err := d.live(ctx)
	if err != nil {
		live = nil
	}
	liveNow := map[string]Channel{}
	for _, c := range live {
		liveNow[c.Broadcast] = c
		if strings.Contains(strings.ToLower(c.Name), needle) && len(result.Live) < limit {
			result.Live = append(result.Live, c)
		}
	}

	rows, err := d.cfg.DB.Query(ctx,
		"SELECT name "+channelsFrom+" ORDER BY starts_with(lower(name), $1) DESC, lower(name) LIMIT $2", needle, limit)
	if err != nil {
		return err
	}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return err
		}
		broadcast := strings.ToLower(name) + ".hang"
		c := liveNow[broadcast]
		result.Channels = append(result.Channels, ChannelMatch{Name: name, Broadcast: broadcast, Live: c.Broadcast != "", Viewers: c.Viewers})
		if len(result.Suggestions) < maxSuggestions && strings.HasPrefix(strings.ToLower(name), needle) {
			result.Suggestions = append(result.Suggestions, name)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	if result.Categories, err = d.categories(ctx, needle, limit); err != nil {
		return err
	}
	result.Clips, err = d.clips(ctx, needle, limit)
	return err
}

// categories returns the categories whose name contains needle. A stream's
// category does not exist yet (Zaal #188 adds it), so this answers none until
// it does; it is its own function so that change touches only this.
func (d *Directory) categories(context.Context, string, int) ([]CategoryMatch, error) {
	return []CategoryMatch{}, nil
}

// clips returns the newest clips that are of a channel, or were made by a
// viewer, whose name contains needle. Clips whose recording is gone are left out.
func (d *Directory) clips(ctx context.Context, needle string, limit int) ([]ClipMatch, error) {
	rows, err := d.cfg.DB.Query(ctx, `SELECT c.id, c.broadcast, u.name, c.duration_ms, c.created_at
		FROM clips c JOIN users u ON u.id = c.user_id
		WHERE c.gone_at IS NULL
		AND (strpos(lower(regexp_replace(c.broadcast, '\.hang$', '')), $1) > 0 OR strpos(lower(u.name), $1) > 0)
		ORDER BY c.created_at DESC, c.id LIMIT $2`, needle, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	clips := []ClipMatch{}
	for rows.Next() {
		var c ClipMatch
		if err := rows.Scan(&c.ID, &c.Broadcast, &c.By, &c.DurationMS, &c.CreatedAt); err != nil {
			return nil, err
		}
		c.Page = "/clip.html?id=" + c.ID
		clips = append(clips, c)
	}
	return clips, rows.Err()
}

func newSearchLimit() *ratelimit.Limiter {
	// A person typing sends a few a second; a burst of 20 then one every 250 ms.
	return ratelimit.New(250*time.Millisecond, 20)
}

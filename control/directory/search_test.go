package directory

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/channel"
	"github.com/subculture-collective/zaal/control/internal/pgtest"
	"github.com/subculture-collective/zaal/control/vod"
)

type searchEnv struct {
	t         *testing.T
	pool      *pgxpool.Pool
	d         *Directory
	handler   http.Handler
	clock     time.Time
	announced []string
	relayErr  error
}

// newSearchEnv serves search from a real Postgres with the account and clip
// tables. Alice and Carol_Live are streamers and bob an admin, so they have
// channels; dave is a viewer and moddy a moderator, so they have none. Clips,
// oldest first: clip-alice-1 of alice's by dave, clip-bob-01 of bob's by Alice,
// clip-alice-2 of alice's by dave whose recording is gone, clip-alice-3 of
// alice's by bob.
func newSearchEnv(t *testing.T) *searchEnv {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := uint32(l.Addr().(*net.TCPAddr).Port)
	_ = l.Close()
	pg, err := pgtest.Start(port, "")
	if err != nil {
		t.Fatalf("%v (the first run downloads Postgres from Maven Central)", err)
	}
	t.Cleanup(func() { _ = pg.Stop() })
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, pg.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := auth.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if err := vod.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if err := channel.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	ids := map[string]string{}
	for _, u := range [][2]string{{"Alice", "streamer"}, {"bob", "admin"}, {"Carol_Live", "streamer"}, {"dave", "viewer"}, {"moddy", "moderator"}} {
		var id string
		if err := pool.QueryRow(ctx, "INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id",
			strings.ToLower(u[0])+"@example.com", u[0], u[1]).Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids[u[0]] = id
	}
	base := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	for i, c := range []struct {
		id, broadcast, by string
		gone              bool
	}{
		{"clip-alice-1", "alice.hang", "dave", false},
		{"clip-bob-01", "bob.hang", "Alice", false},
		{"clip-alice-2", "alice.hang", "dave", true},
		{"clip-alice-3", "alice.hang", "bob", false},
	} {
		var gone *time.Time
		if c.gone {
			gone = &base
		}
		if _, err := pool.Exec(ctx, `INSERT INTO clips (id, user_id, broadcast, recording, duration_ms, renditions, created_at, gone_at)
			VALUES ($1, $2, $3, 'rec', 15000, '[]', $4, $5)`, c.id, ids[c.by], c.broadcast, base.Add(time.Duration(i)*time.Hour), gone); err != nil {
			t.Fatal(err)
		}
	}
	e := &searchEnv{t: t, pool: pool, clock: time.Unix(1_800_000_000, 0)}
	e.d = New(Config{
		Announced: func(context.Context) ([]string, error) { return e.announced, e.relayErr },
		ChannelNames: func(_ context.Context, broadcasts []string) (map[string]string, error) {
			names := map[string]string{}
			for _, b := range broadcasts {
				names[b] = strings.TrimSuffix(b, ".hang")
			}
			return names, nil
		},
		Streams: func(ctx context.Context, broadcasts []string) (map[string]channel.Stream, error) {
			return channel.Streams(ctx, pool, broadcasts)
		},
		ClientIP: func(r *http.Request) string { return r.RemoteAddr },
		DB:       pool,
	})
	e.d.now = func() time.Time { return e.clock }
	e.handler = e.d.Handler()
	return e
}

// raw asks for a search a second after the last, so the shared live reading
// has aged out and the limiter has refilled.
func (e *searchEnv) raw(query string) *httptest.ResponseRecorder {
	e.clock = e.clock.Add(time.Second)
	r := httptest.NewRequest(http.MethodGet, "/api/search?"+query, nil)
	r.RemoteAddr = "192.0.2.1:1"
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	return w
}

func (e *searchEnv) search(q string, extra ...string) SearchResult {
	e.t.Helper()
	query := "q=" + url.QueryEscape(q)
	if len(extra) > 0 {
		query += "&" + extra[0]
	}
	w := e.raw(query)
	if w.Code != http.StatusOK {
		e.t.Fatalf("search %q: %d %s", q, w.Code, w.Body)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		e.t.Errorf("Cache-Control = %q", got)
	}
	// Every list is an array, never null.
	body := w.Body.String()
	if strings.Contains(body, "null") {
		e.t.Fatalf("search %q has null in %s", q, body)
	}
	var res SearchResult
	if err := json.Unmarshal([]byte(body), &res); err != nil {
		e.t.Fatal(err)
	}
	return res
}

func channelNames(res SearchResult) []string {
	names := []string{}
	for _, c := range res.Channels {
		names = append(names, c.Name)
	}
	return names
}

func clipIDs(res SearchResult) []string {
	ids := []string{}
	for _, c := range res.Clips {
		ids = append(ids, c.ID)
	}
	return ids
}

func TestSearchEmptyQuery(t *testing.T) {
	e := newSearchEnv(t)
	want := `{"query":"","suggestions":[],"channels":[],"live":[],"categories":[],"clips":[]}` + "\n"
	for _, q := range []string{"q=", "q=%20%20", "q=%20%09", ""} {
		w := e.raw(q)
		if w.Code != http.StatusOK || w.Body.String() != want {
			t.Errorf("%q: %d %s", q, w.Code, w.Body)
		}
	}
}

func TestSearchOneCharacterIsSuggestionsOnly(t *testing.T) {
	e := newSearchEnv(t)
	e.announced = []string{"alice.hang"}
	res := e.search("A")
	if !slices.Equal(res.Suggestions, []string{"Alice"}) {
		t.Errorf("suggestions = %v", res.Suggestions)
	}
	if len(res.Channels)+len(res.Live)+len(res.Categories)+len(res.Clips) != 0 {
		t.Errorf("one character answered more than suggestions: %+v", res)
	}
	// Starts with, not contains: "l" is inside Alice and Carol_Live but starts
	// neither. Viewers and moderators have no channel to suggest.
	for _, q := range []string{"l", "d", "m", "é"} {
		if got := e.search(q).Suggestions; len(got) != 0 {
			t.Errorf("%s suggestions = %v", q, got)
		}
	}
	// It does not read the relay.
	e.d.cfg.Announced = func(context.Context) ([]string, error) {
		t.Error("one character read the relay")
		return nil, nil
	}
	if got := e.search("b").Suggestions; !slices.Equal(got, []string{"bob"}) {
		t.Errorf("b suggestions = %v", got)
	}
}

func TestSearchGroupsAndLiveFlag(t *testing.T) {
	e := newSearchEnv(t)
	e.announced = []string{"alice.hang", "carol_live.hang", "other.hang"}
	e.d.viewers.beat("1.1.1.1", "viewer-aaaaaaaaaaaa", "alice.hang", e.clock.Add(time.Second))

	res := e.search("al")
	if got := channelNames(res); !slices.Equal(got, []string{"Alice"}) {
		t.Fatalf("channels = %v", got)
	}
	if c := res.Channels[0]; !c.Live || c.Broadcast != "alice.hang" || c.Viewers != 1 {
		t.Errorf("alice = %+v", c)
	}
	if len(res.Live) != 1 || res.Live[0].Name != "alice" || res.Live[0].Broadcast != "alice.hang" || res.Live[0].Viewers != 1 {
		t.Errorf("live = %+v", res.Live)
	}
	if !slices.Equal(res.Suggestions, []string{"Alice"}) {
		t.Errorf("suggestions = %v", res.Suggestions)
	}
	// Alice's clips and the clip Alice made, newest first, without the gone one.
	if !slices.Equal(clipIDs(res), []string{"clip-alice-3", "clip-bob-01", "clip-alice-1"}) {
		t.Errorf("clips = %v", clipIDs(res))
	}
	if c := res.Clips[0]; c.Page != "/clip.html?id=clip-alice-3" || c.By != "bob" || c.DurationMS != 15000 || c.Broadcast != "alice.hang" {
		t.Errorf("clip = %+v", c)
	}
	if res.Categories == nil || len(res.Categories) != 0 {
		t.Errorf("categories = %v", res.Categories)
	}

	// A channel that is not live is found, flagged not live, and not under live.
	res = e.search("bo")
	if len(res.Channels) != 1 || res.Channels[0].Live || res.Channels[0].Viewers != 0 || len(res.Live) != 0 {
		t.Errorf("bob = %+v", res)
	}
	// A live stream with no matching account is still a live stream.
	if res := e.search("other"); len(res.Live) != 1 || len(res.Channels) != 0 {
		t.Errorf("other = %+v", res)
	}
}

func TestSearchMatching(t *testing.T) {
	e := newSearchEnv(t)
	// Case does not matter, and the query matches inside a name.
	for q, want := range map[string][]string{
		"LIVE": {"Carol_Live"},
		"ar":   {"Carol_Live"},
		"ca":   {"Carol_Live"},
		"_l":   {"Carol_Live"},
		"BOB":  {"bob"},
	} {
		if got := channelNames(e.search(q)); !slices.Equal(got, want) {
			t.Errorf("%s = %v, want %v", q, got, want)
		}
	}
	// A name that starts with the query comes before one that only contains it.
	if _, err := e.pool.Exec(context.Background(),
		"INSERT INTO users (email, name, password_hash, role) VALUES ('z@example.com', 'alibi', 'x', 'streamer'), ('a@example.com', 'aaaa_ali', 'x', 'streamer')"); err != nil {
		t.Fatal(err)
	}
	if got := channelNames(e.search("ali")); !slices.Equal(got, []string{"alibi", "Alice", "aaaa_ali"}) {
		t.Errorf("ali = %v", got)
	}
	// Viewers and moderators are not channels.
	for _, q := range []string{"dave", "moddy"} {
		if res := e.search(q); len(res.Channels) != 0 {
			t.Errorf("%s: %v", q, channelNames(res))
		}
	}
	// A viewer's clips are found by their name, though they have no channel.
	if got := clipIDs(e.search("dave")); !slices.Equal(got, []string{"clip-alice-1"}) {
		t.Errorf("dave clips = %v", got)
	}
	// ".hang" is not part of a channel's name.
	if res := e.search("hang"); len(res.Channels)+len(res.Clips) != 0 {
		t.Errorf("hang = %+v", res)
	}
	// SQL pattern characters and quotes match themselves.
	for _, q := range []string{"%%", "__", "a%", `\\`, "'; DROP TABLE users; --", `"`} {
		if res := e.search(q); len(res.Channels)+len(res.Clips) != 0 {
			t.Errorf("%q = %+v", q, res)
		}
	}
	// Surrounding space is ignored.
	if res := e.search("  alice "); res.Query != "alice" || len(res.Channels) != 1 {
		t.Errorf("padded = %+v", res)
	}
}

func TestSearchLimits(t *testing.T) {
	e := newSearchEnv(t)
	var names []string
	for i := range 40 {
		name := "many_" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		names = append(names, name)
		if _, err := e.pool.Exec(context.Background(), "INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, 'x', 'streamer')", name+"@example.com", name); err != nil {
			t.Fatal(err)
		}
		e.announced = append(e.announced, name+".hang")
	}
	for _, c := range []struct {
		extra string
		want  int
	}{{"", defaultLimit}, {"limit=3", 3}, {"limit=1000", maxLimit}, {"limit=0", defaultLimit}, {"limit=-4", defaultLimit}, {"limit=x", defaultLimit}} {
		res := e.search("many", c.extra)
		if len(res.Channels) != c.want || len(res.Live) != c.want {
			t.Errorf("limit %q: %d channels, %d live, want %d", c.extra, len(res.Channels), len(res.Live), c.want)
		}
		if len(res.Suggestions) != min(c.want, maxSuggestions) {
			t.Errorf("limit %q: suggestions = %v", c.extra, res.Suggestions)
		}
	}
	if got := e.search("many", "limit=3").Channels[0].Name; got != names[0] {
		t.Errorf("first = %s", got)
	}
	if got := e.search("m").Suggestions; len(got) != maxSuggestions {
		t.Errorf("one character: %v", got)
	}
	// A long query is cut, not refused.
	if res := e.search(strings.Repeat("x", 500)); len([]rune(res.Query)) != maxQuery {
		t.Errorf("query length %d", len([]rune(res.Query)))
	}
}

func TestSearchRelayDown(t *testing.T) {
	e := newSearchEnv(t)
	e.relayErr = context.DeadlineExceeded
	res := e.search("alice")
	if len(res.Channels) != 1 || res.Channels[0].Live || len(res.Live) != 0 || len(res.Clips) == 0 {
		t.Errorf("relay down: %+v", res)
	}
}

func TestSearchDatabaseDown(t *testing.T) {
	e := newSearchEnv(t)
	e.pool.Close()
	for _, q := range []string{"alice", "a"} {
		if w := e.raw("q=" + q); w.Code != http.StatusServiceUnavailable {
			t.Errorf("database down, q=%s: %d %s", q, w.Code, w.Body)
		}
	}
	// An empty query needs no database.
	if w := e.raw("q="); w.Code != http.StatusOK {
		t.Errorf("empty with database down: %d", w.Code)
	}
}

func TestSearchRateLimit(t *testing.T) {
	e := newSearchEnv(t)
	// The clock stands still, so nothing refills between requests.
	do := func(ip, q string) int {
		r := httptest.NewRequest(http.MethodGet, "/api/search?q="+q, nil)
		r.RemoteAddr = ip
		w := httptest.NewRecorder()
		e.handler.ServeHTTP(w, r)
		if w.Code == http.StatusTooManyRequests && w.Header().Get("Retry-After") == "" {
			t.Error("429 without Retry-After")
		}
		return w.Code
	}
	for i := range 20 {
		if got := do("192.0.2.9:1", "a"); got != http.StatusOK {
			t.Fatalf("request %d: %d", i, got)
		}
	}
	if got := do("192.0.2.9:1", "a"); got != http.StatusTooManyRequests {
		t.Errorf("21st request: %d", got)
	}
	if got := do("192.0.2.10:1", "a"); got != http.StatusOK {
		t.Errorf("another client: %d", got)
	}
	// An empty query costs nothing, so it is not limited.
	if got := do("192.0.2.9:1", ""); got != http.StatusOK {
		t.Errorf("empty query while limited: %d", got)
	}
}

func TestSearchOnlyGET(t *testing.T) {
	e := newSearchEnv(t)
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/search?q=alice", nil))
	if w.Code != http.StatusMethodNotAllowed && w.Code != http.StatusForbidden {
		t.Errorf("POST: %d", w.Code)
	}
}

func TestNoSearchWithoutDatabase(t *testing.T) {
	f := newFake(t)
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/search?q=alice", nil))
	if w.Code != http.StatusNotFound {
		t.Errorf("without DB: %d", w.Code)
	}
}

// setCategory gives a user's channel a category, as the streamer's info does.
func (e *searchEnv) setCategory(user, category string) {
	e.t.Helper()
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO channel_info (user_id, category)
		SELECT id, $2 FROM users WHERE name = $1`, user, category); err != nil {
		e.t.Fatal(err)
	}
}

func (e *searchEnv) liveCategories() []Category {
	e.t.Helper()
	e.clock = e.clock.Add(time.Second)
	r := httptest.NewRequest(http.MethodGet, "/api/categories", nil)
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	var got struct{ Categories []Category }
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Categories == nil {
		e.t.Fatalf("categories: %d %s", w.Code, w.Body)
	}
	return got.Categories
}

func TestCategoriesFoldCaseAndCountLive(t *testing.T) {
	e := newSearchEnv(t)
	e.announced = []string{"alice.hang", "carol_live.hang", "bob.hang"}
	e.setCategory("Alice", "Speedrunning")
	e.setCategory("Carol_Live", "  speedrunning ")
	e.setCategory("bob", "Just Chatting")
	// A recording made under a category that nobody streams now.
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO recording_stats (broadcast, recording, category) VALUES ('dave.hang', 'r1', 'Chess')`); err != nil {
		t.Fatal(err)
	}
	e.d.viewers.beat("1.1.1.1", "viewer-aaaaaaaaaaaa", "alice.hang", e.clock.Add(time.Second))
	e.d.viewers.beat("1.1.1.2", "viewer-bbbbbbbbbbbb", "carol_live.hang", e.clock.Add(time.Second))
	e.d.viewers.beat("1.1.1.3", "viewer-cccccccccccc", "bob.hang", e.clock.Add(time.Second))
	e.d.viewers.beat("1.1.1.4", "viewer-dddddddddddd", "bob.hang", e.clock.Add(time.Second))
	e.d.viewers.beat("1.1.1.5", "viewer-eeeeeeeeeeee", "bob.hang", e.clock.Add(time.Second))

	// Two spellings are one category, counted together; the most watched comes first.
	want := []Category{
		{Name: "Just Chatting", Slug: "just-chatting", Channels: 1, Viewers: 3},
		{Name: "Speedrunning", Slug: "speedrunning", Channels: 2, Viewers: 2},
	}
	if got := e.liveCategories(); !slices.Equal(got, want) {
		t.Errorf("live categories = %+v, want %+v", got, want)
	}

	// Search finds each category once, with its live counts, and finds one that is not live.
	if got := e.search("SPEED").Categories; !slices.Equal(got, []CategoryMatch{{Name: "Speedrunning", Slug: "speedrunning", Channels: 2, Viewers: 2}}) {
		t.Errorf("search speed = %+v", got)
	}
	if got := e.search("chess").Categories; !slices.Equal(got, []CategoryMatch{{Name: "Chess", Slug: "chess"}}) {
		t.Errorf("search chess = %+v", got)
	}
	// Names that start with the query come before names that only contain it; ties go by slug.
	e.setCategory("dave", "Chat about chess")
	if got := e.search("ch", "limit=1").Categories; len(got) != 1 || got[0].Slug != "chat-about-chess" {
		t.Errorf("search ch limit 1 = %+v", got)
	}
}

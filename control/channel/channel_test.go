package channel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/internal/pgtest"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

func statusOf(err error) int {
	if e, ok := errors.AsType[*httpError](err); ok {
		return e.status
	}
	return 0
}

func TestCheckTidies(t *testing.T) {
	got, err := Check(Info{
		Stream: Stream{
			Title:    "  Any% tonight  ",
			Category: "Speedrunning",
			Tags:     []string{"PB", " ", "pb", "Élan", "日本語"},
			Language: "en",
		},
		About:  " Hi.\nI speedrun. ",
		Links:  []Link{{"", ""}, {"", "https://example.com/me"}, {"Shop", "http://example.com/shop"}},
		Panels: []Panel{{}, {Title: "Rules", Text: "Be kind.\n\nNo spoilers.", ImageURL: "https://example.com/r.png", LinkURL: "https://example.com/rules"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := Info{
		Stream: Stream{Title: "Any% tonight", Category: "Speedrunning", Tags: []string{"PB", "Élan", "日本語"}, Language: "en"},
		About:  "Hi.\nI speedrun.",
		Links:  []Link{{"https://example.com/me", "https://example.com/me"}, {"Shop", "http://example.com/shop"}},
		Panels: []Panel{{Title: "Rules", Text: "Be kind.\n\nNo spoilers.", ImageURL: "https://example.com/r.png", LinkURL: "https://example.com/rules"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Check = %+v\nwant %+v", got, want)
	}
	if got, err := Check(Info{}); err != nil || got.Tags == nil || got.Links == nil || got.Panels == nil {
		t.Fatalf("Check of nothing = %+v, %v", got, err)
	}
}

func TestCheckRefuses(t *testing.T) {
	many := func(n int, s string) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = s + strings.Repeat("x", i)
		}
		return out
	}
	for name, info := range map[string]Info{
		"long title":        {Stream: Stream{Title: strings.Repeat("é", MaxTitle+1)}},
		"title on 2 lines":  {Stream: Stream{Title: "a\nb"}},
		"long category":     {Stream: Stream{Category: strings.Repeat("c", MaxCategory+1)}},
		"tag with a space":  {Stream: Stream{Tags: []string{"two words"}}},
		"tag with a hash":   {Stream: Stream{Tags: []string{"#tag"}}},
		"long tag":          {Stream: Stream{Tags: []string{strings.Repeat("t", MaxTag+1)}}},
		"too many tags":     {Stream: Stream{Tags: many(MaxTags+1, "t")}},
		"language":          {Stream: Stream{Language: "English"}},
		"language case":     {Stream: Stream{Language: "EN"}},
		"long about":        {About: strings.Repeat("a", MaxAbout+1)},
		"control in about":  {About: "a\x00b"},
		"http avatar":       {AvatarURL: "http://example.com/a.png"},
		"script avatar":     {AvatarURL: "javascript:alert(1)"},
		"relative avatar":   {AvatarURL: "/a.png"},
		"javascript link":   {Links: []Link{{"x", "javascript:alert(1)"}}},
		"link without url":  {Links: []Link{{"Shop", ""}}},
		"link with user":    {Links: []Link{{"x", "https://me:pw@example.com/"}}},
		"long link":         {Links: []Link{{"x", "https://example.com/" + strings.Repeat("a", MaxURL)}}},
		"too many links":    {Links: []Link{{"a", "https://a.example"}, {"b", "https://b.example"}, {"c", "https://c.example"}, {"d", "https://d.example"}, {"e", "https://e.example"}, {"f", "https://f.example"}}},
		"data panel image":  {Panels: []Panel{{Title: "x", ImageURL: "data:image/png;base64,AAAA"}}},
		"http panel image":  {Panels: []Panel{{Title: "x", ImageURL: "http://example.com/a.png"}}},
		"panel only a link": {Panels: []Panel{{LinkURL: "https://example.com"}}},
		"long panel text":   {Panels: []Panel{{Text: strings.Repeat("p", MaxPanelTxt+1)}}},
		"too many panels":   {Panels: make([]Panel, MaxPanels+1)},
	} {
		if name == "too many panels" {
			for i := range info.Panels {
				info.Panels[i].Title = "p"
			}
		}
		if _, err := Check(info); statusOf(err) != http.StatusBadRequest {
			t.Errorf("%s: err = %v, want 400", name, err)
		}
	}
}

type channelTest struct {
	t     *testing.T
	pool  *pgxpool.Pool
	h     *Handler
	mux   *http.ServeMux
	users map[string]string
}

func newChannelTest(t *testing.T) *channelTest {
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
	// Twice: the second run finds nothing to do.
	for range 2 {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatal(err)
		}
	}
	ct := &channelTest{t: t, pool: pool, users: map[string]string{}}
	for name, role := range map[string]auth.Role{"Alice_1": auth.Streamer, "bob_2": auth.Streamer, "viewer_3": auth.Viewer, "admin_5": auth.Admin} {
		var id string
		if err := pool.QueryRow(ctx, "INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id",
			name+"@example.com", name, role).Scan(&id); err != nil {
			t.Fatal(err)
		}
		ct.users[name] = id
	}
	ct.h = New(pool, func(r *http.Request) (*auth.User, error) {
		id := r.Header.Get("X-Test-User")
		if id == "" {
			return nil, nil
		}
		u := &auth.User{ID: id}
		err := pool.QueryRow(r.Context(), "SELECT name, role FROM users WHERE id = $1", id).Scan(&u.Name, &u.Role)
		return u, err
	})
	ct.mux = http.NewServeMux()
	ct.h.Routes(ct.mux)
	return ct
}

func (ct *channelTest) do(method, path, user string, body any) *httptest.ResponseRecorder {
	ct.t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			ct.t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	r := httptest.NewRequest(method, path, reader)
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if user != "" {
		r.Header.Set("X-Test-User", ct.users[user])
	}
	w := httptest.NewRecorder()
	ct.mux.ServeHTTP(w, r)
	return w
}

func (ct *channelTest) get(channel string) Info {
	ct.t.Helper()
	w := ct.do("GET", "/api/channels/"+channel+"/info", "", nil)
	if w.Code != http.StatusOK {
		ct.t.Fatalf("get %s: %d %s", channel, w.Code, w.Body)
	}
	var info Info
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
		ct.t.Fatal(err)
	}
	return info
}

func TestStreamerSavesAndAnyoneReadsInfo(t *testing.T) {
	ct := newChannelTest(t)

	// Nothing saved yet: every field, empty.
	w := ct.do("GET", "/api/channels/alice_1/info", "", nil)
	if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) !=
		`{"title":"","category":"","tags":[],"language":"","mature":false,"avatar_url":"","about":"","links":[],"panels":[]}` {
		t.Fatalf("empty info: %d %s", w.Code, w.Body)
	}

	saved := Info{
		Stream:    Stream{Title: "Any% tonight", Category: "Speedrunning", Tags: []string{"PB", "Chill"}, Language: "en", Mature: true},
		AvatarURL: "https://example.com/alice.png",
		About:     "I speedrun.\nMostly platformers.",
		Links:     []Link{{"Shop", "https://example.com/shop"}},
		Panels:    []Panel{{Title: "Rules", Text: "Be kind.", ImageURL: "https://example.com/rules.png", LinkURL: "https://example.com/rules"}},
	}
	w = ct.do("PUT", "/api/channels/alice_1/info", "Alice_1", saved)
	if w.Code != http.StatusOK {
		t.Fatalf("save: %d %s", w.Code, w.Body)
	}
	if got := ct.get("alice_1"); !reflect.DeepEqual(got, saved) {
		t.Fatalf("read back %+v, want %+v", got, saved)
	}

	// Saving again replaces everything; an admin may do it too.
	saved = Info{Stream: Stream{Title: "Off today", Tags: []string{}}, Links: []Link{}, Panels: []Panel{}}
	if w := ct.do("PUT", "/api/channels/alice_1/info", "admin_5", saved); w.Code != http.StatusOK {
		t.Fatalf("admin save: %d %s", w.Code, w.Body)
	}
	if got := ct.get("alice_1"); !reflect.DeepEqual(got, saved) {
		t.Fatalf("after the admin = %+v", got)
	}

	// The directory reads the stream part of saved channels only.
	streams, err := Streams(t.Context(), ct.pool, []string{"alice_1.hang", "bob_2.hang", "nobody.hang", "alice_1"})
	if err != nil {
		t.Fatal(err)
	}
	if want := map[string]Stream{"alice_1.hang": {Title: "Off today", Tags: []string{}}}; !reflect.DeepEqual(streams, want) {
		t.Fatalf("streams = %+v", streams)
	}
}

func TestOnlyTheStreamerOrAnAdminSaves(t *testing.T) {
	ct := newChannelTest(t)
	info := Info{Stream: Stream{Title: "Mine"}}
	for _, tc := range []struct {
		user, channel string
		status        int
	}{
		{"", "alice_1", http.StatusUnauthorized},
		{"bob_2", "alice_1", http.StatusForbidden},
		{"viewer_3", "alice_1", http.StatusForbidden},
		// A viewer has no channel to save.
		{"viewer_3", "viewer_3", http.StatusNotFound},
		{"Alice_1", "nobody", http.StatusNotFound},
		{"Alice_1", "Alice_1", http.StatusNotFound},
	} {
		if w := ct.do("PUT", "/api/channels/"+tc.channel+"/info", tc.user, info); w.Code != tc.status {
			t.Errorf("%s on %s: %d %s, want %d", tc.user, tc.channel, w.Code, w.Body, tc.status)
		}
	}
	if got := ct.get("alice_1"); got.Title != "" {
		t.Fatalf("saved by someone else: %+v", got)
	}
	for _, channel := range []string{"viewer_3", "nobody", "a%20b"} {
		if w := ct.do("GET", "/api/channels/"+channel+"/info", "", nil); w.Code != http.StatusNotFound {
			t.Errorf("get %s: %d", channel, w.Code)
		}
	}

	// A broken rule names its field; other bodies are refused too.
	w := ct.do("PUT", "/api/channels/alice_1/info", "Alice_1", Info{AvatarURL: "http://example.com/a.png"})
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "avatar_url: an https:// URL") {
		t.Fatalf("bad avatar: %d %s", w.Code, w.Body)
	}
	r := httptest.NewRequest("PUT", "/api/channels/alice_1/info", strings.NewReader(`{}`))
	r.Header.Set("X-Test-User", ct.users["Alice_1"])
	rec := httptest.NewRecorder()
	ct.mux.ServeHTTP(rec, r)
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("without JSON type: %d", rec.Code)
	}
	r = httptest.NewRequest("PUT", "/api/channels/alice_1/info", strings.NewReader(`{"about":"`+strings.Repeat("a", maxBody)+`"}`))
	r.Header.Set("X-Test-User", ct.users["Alice_1"])
	r.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ct.mux.ServeHTTP(rec, r)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("too large: %d", rec.Code)
	}

	// Another site's page cannot save.
	r = httptest.NewRequest("PUT", "/api/channels/alice_1/info", strings.NewReader(`{}`))
	r.Header.Set("X-Test-User", ct.users["Alice_1"])
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	rec = httptest.NewRecorder()
	ct.mux.ServeHTTP(rec, r)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", rec.Code)
	}

	// Saves are limited per user.
	ct.h.limit = ratelimit.New(time.Hour, 1)
	if w := ct.do("PUT", "/api/channels/alice_1/info", "Alice_1", info); w.Code != http.StatusOK {
		t.Fatalf("first save: %d", w.Code)
	}
	if w := ct.do("PUT", "/api/channels/alice_1/info", "Alice_1", info); w.Code != http.StatusTooManyRequests {
		t.Fatalf("second save: %d", w.Code)
	}
}

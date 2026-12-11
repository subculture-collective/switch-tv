package follow

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/channel"
	"github.com/subculture-collective/zaal/control/directory"
	"github.com/subculture-collective/zaal/control/internal/pgtest"
	"github.com/subculture-collective/zaal/control/vod"
)

type followTest struct {
	t     *testing.T
	h     *Handler
	mux   *http.ServeMux
	pool  *pgxpool.Pool
	users map[string]string
	// What the directory answers.
	live    []directory.Channel
	liveErr error
}

func newFollowTest(t *testing.T) *followTest {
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
	// The list reads recording_stats.
	if err := vod.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	// Twice: the second run finds nothing to do.
	for range 2 {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatal(err)
		}
	}
	ft := &followTest{t: t, pool: pool, users: map[string]string{}}
	for name, role := range map[string]auth.Role{
		"Alice_1": auth.Streamer, "bob_2": auth.Streamer, "carol_3": auth.Admin, "dave_4": auth.Streamer,
		"viewer_5": auth.Viewer, "other_6": auth.Viewer,
	} {
		ft.addUser(name, role)
	}
	ft.h = New(pool, func(r *http.Request) (*auth.User, error) {
		id := r.Header.Get("X-Test-User")
		if id == "" {
			return nil, nil
		}
		return &auth.User{ID: id}, nil
	}, func(context.Context) ([]directory.Channel, error) { return ft.live, ft.liveErr })
	ft.mux = http.NewServeMux()
	ft.h.Routes(ft.mux)
	return ft
}

func (ft *followTest) addUser(name string, role auth.Role) {
	ft.t.Helper()
	var id string
	if err := ft.pool.QueryRow(context.Background(), "INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id",
		name+"@example.com", name, role).Scan(&id); err != nil {
		ft.t.Fatal(err)
	}
	ft.users[name] = id
}

func (ft *followTest) exec(sql string, args ...any) {
	ft.t.Helper()
	if _, err := ft.pool.Exec(context.Background(), sql, args...); err != nil {
		ft.t.Fatal(err)
	}
}

func (ft *followTest) do(method, path, user string, header ...string) *httptest.ResponseRecorder {
	ft.t.Helper()
	req := httptest.NewRequest(method, path, nil)
	if user != "" {
		req.Header.Set("X-Test-User", ft.users[user])
	}
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	ft.mux.ServeHTTP(w, req)
	return w
}

// change follows (PUT) or unfollows (DELETE) and checks the status.
func (ft *followTest) change(method, user, name string, status int) {
	ft.t.Helper()
	if w := ft.do(method, "/api/channels/"+name+"/follow", user); w.Code != status {
		ft.t.Fatalf("%s %s by %s: %d %s, want %d", method, name, user, w.Code, w.Body, status)
	}
}

func (ft *followTest) list(user string) []Channel {
	ft.t.Helper()
	w := ft.do("GET", "/api/follows", user)
	var got struct{ Channels []Channel }
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK {
		ft.t.Fatalf("list: %d %s %v", w.Code, w.Body, err)
	}
	return got.Channels
}

func names(channels []Channel) string {
	var names []string
	for _, c := range channels {
		names = append(names, c.Name)
	}
	return fmt.Sprint(names)
}

func TestFollowAndUnfollowAreIdempotent(t *testing.T) {
	ft := newFollowTest(t)
	if w := ft.do("GET", "/api/follows", "viewer_5"); w.Body.String() != "{\"channels\":[]}\n" {
		t.Fatalf("empty list: %s", w.Body)
	}
	for range 2 {
		ft.change("PUT", "viewer_5", "alice_1", http.StatusNoContent)
	}
	if got := names(ft.list("viewer_5")); got != "[Alice_1]" {
		t.Fatalf("after following: %s", got)
	}
	if got := names(ft.list("other_6")); got != "[]" {
		t.Fatalf("another viewer's list: %s", got)
	}
	for range 2 {
		ft.change("DELETE", "viewer_5", "alice_1", http.StatusNoContent)
	}
	ft.change("DELETE", "viewer_5", "nobody", http.StatusNoContent)
	if got := names(ft.list("viewer_5")); got != "[]" {
		t.Fatalf("after unfollowing: %s", got)
	}
}

func TestRefusals(t *testing.T) {
	ft := newFollowTest(t)
	for _, method := range []string{"PUT", "DELETE"} {
		ft.change(method, "", "alice_1", http.StatusUnauthorized)
		if w := ft.do(method, "/api/channels/alice_1/follow", "viewer_5", "Sec-Fetch-Site", "cross-site"); w.Code != http.StatusForbidden {
			t.Errorf("cross-site %s: %d", method, w.Code)
		}
	}
	if w := ft.do("GET", "/api/follows", ""); w.Code != http.StatusUnauthorized {
		t.Errorf("signed-out list: %d", w.Code)
	}
	// No account, an account that has no channel, and a name that is not in lower case.
	for _, name := range []string{"nobody", "other_6", "Alice_1", "alice_1.hang"} {
		ft.change("PUT", "viewer_5", name, http.StatusNotFound)
	}
	if got := names(ft.list("viewer_5")); got != "[]" {
		t.Errorf("list: %s", got)
	}
}

func TestListsLiveChannelsFirst(t *testing.T) {
	ft := newFollowTest(t)
	ft.addUser("erin_7", auth.Streamer)
	for _, name := range []string{"alice_1", "bob_2", "carol_3", "dave_4", "erin_7"} {
		ft.change("PUT", "viewer_5", name, http.StatusNoContent)
	}
	ft.exec(`INSERT INTO recording_stats (broadcast, recording) VALUES
		('alice_1.hang', '20260101T120000Z'), ('alice_1.hang', '20260301T120000.5Z'),
		('dave_4.hang', '20260201T120000Z'), ('bob_2.hang', '20260401T120000Z')`)
	started := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)
	ft.live = []directory.Channel{
		{Name: "carol_3", Broadcast: "carol_3.hang", Viewers: 7, StartedAt: started, Stream: channel.Stream{Category: "Music", Tags: []string{}}},
		{Name: "bob_2", Broadcast: "bob_2.hang", Viewers: 2, StartedAt: started, Stream: channel.Stream{Tags: []string{}}},
	}
	got := ft.list("viewer_5")
	if names(got) != "[carol_3 bob_2 Alice_1 dave_4 erin_7]" {
		t.Fatalf("order: %s", names(got))
	}
	if c := got[0]; !c.Live || c.Viewers != 7 || c.Category != "Music" || c.StartedAt == nil || !c.StartedAt.Equal(started) || c.LastLiveAt != nil {
		t.Errorf("live: %+v", c)
	}
	want := time.Date(2026, 3, 1, 12, 0, 0, 500_000_000, time.UTC)
	if c := got[2]; c.Live || c.Viewers != 0 || c.StartedAt != nil || c.LastLiveAt == nil || !c.LastLiveAt.Equal(want) || c.Broadcast != "alice_1.hang" || c.Tags == nil {
		t.Errorf("offline: %+v", c)
	}
	if got[4].LastLiveAt != nil {
		t.Errorf("never live: %+v", got[4])
	}

	// Without the relay the follows are still there, none of them live.
	ft.live, ft.liveErr = nil, errors.New("relay down")
	if got := ft.list("viewer_5"); len(got) != 5 || got[0].Live {
		t.Errorf("relay down: %+v", got)
	}
}

func TestDeletedAccountsAndLostChannels(t *testing.T) {
	ft := newFollowTest(t)
	for _, name := range []string{"alice_1", "bob_2"} {
		ft.change("PUT", "viewer_5", name, http.StatusNoContent)
		ft.change("PUT", "other_6", name, http.StatusNoContent)
	}
	count := func() (n int) {
		if err := ft.pool.QueryRow(context.Background(), "SELECT count(*) FROM follows").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	// A channel that loses the role leaves the list, comes back with it, and can be unfollowed.
	ft.exec("UPDATE users SET role = 'viewer' WHERE id = $1", ft.users["bob_2"])
	if got := names(ft.list("viewer_5")); got != "[Alice_1]" {
		t.Errorf("without the role: %s", got)
	}
	ft.change("DELETE", "other_6", "bob_2", http.StatusNoContent)
	ft.exec("UPDATE users SET role = 'streamer' WHERE id = $1", ft.users["bob_2"])
	if got := names(ft.list("viewer_5")); got != "[Alice_1 bob_2]" {
		t.Errorf("role back: %s", got)
	}

	ft.exec("DELETE FROM users WHERE id = $1", ft.users["viewer_5"])
	if n := count(); n != 1 {
		t.Errorf("after deleting the follower: %d follows", n)
	}
	ft.exec("DELETE FROM users WHERE id = $1", ft.users["Alice_1"])
	if n := count(); n != 0 {
		t.Errorf("after deleting the channel: %d follows", n)
	}
}

func TestLimits(t *testing.T) {
	ft := newFollowTest(t)
	now := time.Now()
	ft.h.now = func() time.Time { return now }
	// Fill the account to one short of the limit.
	ft.exec(`WITH made AS (
			INSERT INTO users (email, name, password_hash, role)
			SELECT 'c' || n || '@example.com', 'c_' || n, 'x', 'streamer' FROM generate_series(1, $2::int) n RETURNING id)
		INSERT INTO follows (follower_id, channel_id) SELECT $1, id FROM made`, ft.users["viewer_5"], MaxFollows-1)
	ft.change("PUT", "viewer_5", "alice_1", http.StatusNoContent)
	ft.change("PUT", "viewer_5", "bob_2", http.StatusConflict)
	// Following one again is still fine, and unfollowing makes room.
	ft.change("PUT", "viewer_5", "alice_1", http.StatusNoContent)
	ft.change("DELETE", "viewer_5", "alice_1", http.StatusNoContent)
	ft.change("PUT", "viewer_5", "bob_2", http.StatusNoContent)

	// 30 changes at once, then one every 2 s, per user.
	for range 30 {
		ft.change("PUT", "other_6", "alice_1", http.StatusNoContent)
	}
	w := ft.do("DELETE", "/api/channels/alice_1/follow", "other_6")
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "2" {
		t.Fatalf("31st: %d, Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
	now = now.Add(2 * time.Second)
	ft.change("DELETE", "other_6", "alice_1", http.StatusNoContent)
}

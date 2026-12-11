package vod

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestListsClips(t *testing.T) {
	ct := newClipTest(t)
	clipRecording(ct.m, 4, 4, true, clipStart.Add(20*time.Second))
	ctx := context.Background()
	a := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":0,"duration_ms":5000}`)
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET id = 'aaaaaaaaaaaa' WHERE id = $1", a.ID); err != nil {
		t.Fatal(err)
	}
	a.ID = "aaaaaaaaaaaa"
	// Copies under other IDs, channels, categories and ages. Their IDs start
	// with the letter the lists below name them by.
	copyClip := func(id, broadcast, category string, views int, age time.Duration) {
		t.Helper()
		var cat *string
		if category != "" {
			cat = &category
		}
		if _, err := ct.pool.Exec(ctx, `INSERT INTO clips (id, user_id, broadcast, recording, started_at, duration_ms, renditions, created_at, views, category)
			SELECT $1, user_id, $2, recording, started_at, duration_ms, renditions, $3, $4, $5 FROM clips WHERE id = $6`,
			id, broadcast, ct.now.Add(-age), views, cat, a.ID); err != nil {
			t.Fatal(err)
		}
	}
	// a: alice, chess, 5 views, 2 hours old.
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET created_at = $1, views = 5, category = 'chess' WHERE id = $2", ct.now.Add(-2*time.Hour), a.ID); err != nil {
		t.Fatal(err)
	}
	copyClip("bbbbbbbbbbbb", "alice.hang", "chess", 50, 3*24*time.Hour)
	copyClip("cccccccccccc", "bob.hang", "chess", 9, 10*24*time.Hour)
	copyClip("dddddddddddd", "bob.hang", "", 100, 40*24*time.Hour)
	// Hidden by a report, and gone with its recording: never listed.
	copyClip("eeeeeeeeeeee", "bob.hang", "chess", 1000, time.Hour)
	copyClip("ffffffffffff", "bob.hang", "chess", 2000, time.Hour)
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET hidden_at = $1 WHERE id = 'eeeeeeeeeeee'", ct.now); err != nil {
		t.Fatal(err)
	}
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET gone_at = $1 WHERE id = 'ffffffffffff'", ct.now); err != nil {
		t.Fatal(err)
	}

	list := func(query string) []string {
		t.Helper()
		w := ct.do(http.MethodGet, "/api/clips"+query, "")
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", query, w.Code, w.Body)
		}
		var got clipList
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, c := range got.Clips {
			ids = append(ids, c.ID[:1])
		}
		return ids
	}
	first := "a"
	cases := []struct {
		query string
		want  []string
	}{
		{"", []string{first, "b", "c", "d"}},
		{"?channel=alice.hang", []string{first, "b"}},
		{"?channel=bob.hang&sort=top", []string{"d", "c"}},
		{"?channel=bob.hang&channel=alice.hang", []string{first, "b", "c", "d"}},
		{"?channel=bob.hang&channel=carol.hang", []string{"c", "d"}},
		{"?channel=&channel=alice.hang", []string{first, "b"}},
		{"?channel=", []string{first, "b", "c", "d"}},
		{"?category=chess&sort=top", []string{"b", "c", first}},
		{"?category=CHESS&sort=top", []string{"b", "c", first}},
		{"?category=nothing", []string{}},
		{"?window=24h", []string{first}},
		{"?window=7d&sort=top", []string{"b", first}},
		{"?window=30d", []string{first, "b", "c"}},
		{"?category=chess&limit=2", []string{first, "b"}},
		{"?category=chess&limit=2&offset=2", []string{"c"}},
		{"?channel=alice.hang&category=chess&window=7d&sort=top", []string{"b", first}},
	}
	for _, tc := range cases {
		if got := list(tc.query); strings.Join(got, ",") != strings.Join(tc.want, ",") {
			t.Errorf("%s: got %v, want %v", tc.query, got, tc.want)
		}
	}
	tooMany := "?channel=a.hang" + strings.Repeat("&channel=a.hang", maxClipChannels)
	for _, query := range []string{"?window=1y", "?sort=best", "?channel=A..b", "?channel=a.hang&channel=A..b", tooMany, "?limit=0", "?limit=101", "?offset=-1", "?limit=x"} {
		if w := ct.do(http.MethodGet, "/api/clips"+query, ""); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", query, w.Code)
		}
	}

	// Opening a clip's page counts a view, which moves it up the top list.
	for range 60 {
		ct.do(http.MethodGet, "/api/clips/"+a.ID, "")
	}
	if got := list("?channel=alice.hang&sort=top"); got[0] != first {
		t.Errorf("top after views: %v", got)
	}
}

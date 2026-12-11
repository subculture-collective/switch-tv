package vod

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestRecordingsCarryViewsAndCategory(t *testing.T) {
	ct := newClipTest(t)
	ct.h.WithStats(ct.pool)
	clipRecording(ct.m, 2, 2, true, clipStart.Add(20*time.Second))

	list := func() Recording {
		t.Helper()
		w := ct.do(http.MethodGet, "/api/vods?broadcast=alice.hang", "")
		var got struct{ Recordings []Recording }
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || len(got.Recordings) != 1 {
			t.Fatalf("list: %d %s", w.Code, w.Body)
		}
		return got.Recordings[0]
	}

	// Nobody has played it and the streamer has set no category.
	if got := list(); got.Views != 0 || got.Category != "" {
		t.Errorf("fresh recording = %+v", got)
	}

	// Each play of its playlist counts, whatever the category does afterwards.
	for range 2 {
		if w := ct.do(http.MethodGet, "/api/vods/alice.hang/"+rec+"/index.m3u8", ""); w.Code != http.StatusOK {
			t.Fatalf("playlist: %d %s", w.Code, w.Body)
		}
	}
	if _, err := ct.pool.Exec(t.Context(), `WITH u AS (
		INSERT INTO users (email, name, password_hash, role) VALUES ('a@example.com', 'Alice', 'x', 'streamer') RETURNING id)
		INSERT INTO channel_info (user_id, title, category) SELECT id, 'Rook endgames', 'Chess' FROM u`); err != nil {
		t.Fatal(err)
	}
	if got := list(); got.Views != 2 || got.Category != "" || got.Title != "" {
		t.Errorf("after two plays = %+v", got)
	}

	// A recording first seen once the channel has a category takes it, and keeps it.
	if _, err := ct.pool.Exec(t.Context(), `DELETE FROM recording_stats`); err != nil {
		t.Fatal(err)
	}
	if got := list(); got.Views != 0 || got.Category != "Chess" || got.Title != "Rook endgames" {
		t.Errorf("with a category = %+v", got)
	}
	if _, err := ct.pool.Exec(t.Context(), `UPDATE channel_info SET category = 'Go'`); err != nil {
		t.Fatal(err)
	}
	if _, err := ct.pool.Exec(t.Context(), `UPDATE channel_info SET title = 'Other'`); err != nil {
		t.Fatal(err)
	}
	if got := list(); got.Category != "Chess" || got.Title != "Rook endgames" {
		t.Errorf("after a change = %+v", got)
	}

	// The category filter takes the name in any case or spacing, or the slug.
	filtered := func(category string) int {
		t.Helper()
		w := ct.do(http.MethodGet, "/api/vods?broadcast=alice.hang&category="+category, "")
		var got struct{ Recordings []Recording }
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK {
			t.Fatalf("filter %q: %d %s", category, w.Code, w.Body)
		}
		return len(got.Recordings)
	}
	for category, want := range map[string]int{"Chess": 1, "chess": 1, "CHESS%20": 1, "Go": 0, "": 1} {
		if got := filtered(category); got != want {
			t.Errorf("category=%q lists %d, want %d", category, got, want)
		}
	}
}

func TestRecordingsListByCategory(t *testing.T) {
	ct := newClipTest(t)
	ct.h.WithStats(ct.pool)
	clipRecording(ct.m, 2, 2, true, clipStart.Add(20*time.Second))
	// A broadcast that is not a name is still refused.
	if w := ct.do(http.MethodGet, "/api/vods?broadcast=..%2Fx", ""); w.Code != http.StatusBadRequest {
		t.Errorf("bad broadcast: %d", w.Code)
	}
	// Stats rows appear when a list or play sees a recording. One has no recording in the
	// bucket, and one is under another category.
	if _, err := ct.pool.Exec(t.Context(), `INSERT INTO recording_stats (broadcast, recording, views, category) VALUES
		('alice.hang', $1, 3, '  Just   Chatting'), ('alice.hang', '20200101T000000Z', 0, 'Just Chatting'), ('bob.hang', $1, 0, 'Chess')`, rec); err != nil {
		t.Fatal(err)
	}
	for _, category := range []string{"just-chatting", "JUST%20CHATTING", "Just%20Chatting"} {
		w := ct.do(http.MethodGet, "/api/vods?category="+category, "")
		var got struct{ Recordings []Recording }
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK {
			t.Fatalf("category %q: %d %s", category, w.Code, w.Body)
		}
		if len(got.Recordings) != 1 || got.Recordings[0].Broadcast != "alice.hang" || got.Recordings[0].ID != rec || got.Recordings[0].Views != 3 {
			t.Errorf("category %q = %+v", category, got.Recordings)
		}
	}
	w := ct.do(http.MethodGet, "/api/vods?category=nothing", "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"recordings":[]`) {
		t.Errorf("unknown category: %d %s", w.Code, w.Body)
	}
	// With neither, every stream's recording that is in the bucket, whatever its category.
	var all struct{ Recordings []Recording }
	w = ct.do(http.MethodGet, "/api/vods", "")
	if err := json.Unmarshal(w.Body.Bytes(), &all); err != nil || w.Code != http.StatusOK {
		t.Fatalf("no category: %d %s", w.Code, w.Body)
	}
	if len(all.Recordings) != 1 || all.Recordings[0].Broadcast != "alice.hang" {
		t.Errorf("no category = %+v", all.Recordings)
	}
}

package vod

import (
	"encoding/json"
	"net/http"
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
		INSERT INTO channel_info (user_id, category) SELECT id, 'Chess' FROM u`); err != nil {
		t.Fatal(err)
	}
	if got := list(); got.Views != 2 || got.Category != "" {
		t.Errorf("after two plays = %+v", got)
	}

	// A recording first seen once the channel has a category takes it, and keeps it.
	if _, err := ct.pool.Exec(t.Context(), `DELETE FROM recording_stats`); err != nil {
		t.Fatal(err)
	}
	if got := list(); got.Views != 0 || got.Category != "Chess" {
		t.Errorf("with a category = %+v", got)
	}
	if _, err := ct.pool.Exec(t.Context(), `UPDATE channel_info SET category = 'Go'`); err != nil {
		t.Fatal(err)
	}
	if got := list(); got.Category != "Chess" {
		t.Errorf("category after a change = %q", got.Category)
	}
}

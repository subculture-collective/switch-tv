package vod

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// get reads a path as the creator, as the other user, or signed out.
func (ct *clipTest) get(path, who string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if who != "" {
		req.Header.Set("Cookie", "__Host-session="+map[string]string{"creator": "x", "other": "other"}[who])
	}
	w := httptest.NewRecorder()
	ct.mux.ServeHTTP(w, req)
	return w
}

func TestAHiddenClipOpensOnlyForItsCreatorAndModerators(t *testing.T) {
	ct := newClipTest(t)
	clipRecording(ct.m, 4, 4, true, clipStart.Add(20*time.Second))
	clip := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":5500,"duration_ms":5000}`)
	ctx := context.Background()
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET hidden_at = $2 WHERE id = $1", clip.ID, ct.now); err != nil {
		t.Fatal(err)
	}
	paths := []string{"/api/clips/" + clip.ID, clip.Playlist, "/api/clips/" + clip.ID + "/source/index.m3u8"}
	for _, who := range []string{"", "other"} {
		for _, path := range paths {
			if w := ct.get(path, who); w.Code != http.StatusNotFound {
				t.Errorf("%q opened %s: %d", who, path, w.Code)
			}
		}
		if w := ct.patch(clip.ID, who, `{"title":"x"}`); w.Code != http.StatusNotFound && w.Code != http.StatusUnauthorized {
			t.Errorf("%q renamed it: %d", who, w.Code)
		}
	}
	for _, path := range paths {
		if w := ct.get(path, "creator"); w.Code != http.StatusOK {
			t.Errorf("creator: %s: %d %s", path, w.Code, w.Body)
		}
	}
	// A moderator opens it too.
	if _, err := ct.pool.Exec(ctx, "UPDATE users SET role = 'moderator' WHERE id = $1", ct.other); err != nil {
		t.Fatal(err)
	}
	if w := ct.get(paths[0], "other"); w.Code != http.StatusOK {
		t.Errorf("moderator: %d %s", w.Code, w.Body)
	}
	// Reviewed and shown again, it opens for everyone.
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET hidden_at = NULL WHERE id = $1", clip.ID); err != nil {
		t.Fatal(err)
	}
	if w := ct.get(paths[0], ""); w.Code != http.StatusOK {
		t.Errorf("shown again: %d", w.Code)
	}
}

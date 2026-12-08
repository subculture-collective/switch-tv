package vod

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// patch sends a rename as the creator, as the other user, or signed out.
func (ct *clipTest) patch(id, who, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPatch, "/api/clips/"+id, strings.NewReader(body))
	switch who {
	case "creator":
		req.Header.Set("Cookie", "__Host-session=x")
	case "other":
		req.Header.Set("Cookie", "__Host-session=other")
	}
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	ct.mux.ServeHTTP(w, req)
	return w
}

func (ct *clipTest) fetch(t *testing.T, id, who string) Clip {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/clips/"+id, nil)
	req.Header.Set("Cookie", "__Host-session="+map[string]string{"creator": "x", "other": "other"}[who])
	w := httptest.NewRecorder()
	ct.mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("get: %d %s", w.Code, w.Body)
	}
	var clip Clip
	if err := json.Unmarshal(w.Body.Bytes(), &clip); err != nil {
		t.Fatal(err)
	}
	return clip
}

func TestRenamesAClip(t *testing.T) {
	ct := newClipTest(t)
	clipRecording(ct.m, 4, 4, true, clipStart.Add(20*time.Second))
	clip := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":5500,"duration_ms":5000}`)
	if clip.Title != "" {
		t.Fatalf("a new clip has the title %q", clip.Title)
	}
	if !ct.fetch(t, clip.ID, "creator").CanRename || ct.fetch(t, clip.ID, "other").CanRename {
		t.Error("only the creator may be offered the rename")
	}

	for _, c := range []struct {
		name, who, body string
		status          int
	}{
		{"signed out", "", `{"title":"x"}`, http.StatusUnauthorized},
		{"another user", "other", `{"title":"x"}`, http.StatusForbidden},
		{"empty", "creator", `{"title":""}`, http.StatusBadRequest},
		{"blank", "creator", `{"title":"  \t "}`, http.StatusBadRequest},
		{"too long", "creator", `{"title":"` + strings.Repeat("é", maxTitle+1) + `"}`, http.StatusBadRequest},
		{"control character", "creator", `{"title":"a\nb"}`, http.StatusBadRequest},
		{"not JSON", "creator", `nope`, http.StatusBadRequest},
	} {
		if w := ct.patch(clip.ID, c.who, c.body); w.Code != c.status {
			t.Errorf("%s: %d %s, want %d", c.name, w.Code, w.Body, c.status)
		}
	}
	if w := ct.patch("AAAAAAAAAAAA", "creator", `{"title":"x"}`); w.Code != http.StatusNotFound {
		t.Errorf("no such clip: %d", w.Code)
	}
	if got := ct.fetch(t, clip.ID, "creator").Title; got != "" {
		t.Fatalf("refused renames changed the title to %q", got)
	}

	// A title of exactly the limit is fine; surrounding space is trimmed.
	long := strings.Repeat("é", maxTitle)
	if w := ct.patch(clip.ID, "creator", `{"title":"`+long+`"}`); w.Code != http.StatusOK {
		t.Fatalf("rename to %d characters: %d %s", maxTitle, w.Code, w.Body)
	}
	if w := ct.patch(clip.ID, "creator", `{"title":"  The save  "}`); w.Code != http.StatusOK {
		t.Fatalf("rename: %d %s", w.Code, w.Body)
	}
	if got := ct.fetch(t, clip.ID, "other").Title; got != "The save" {
		t.Errorf("title %q, want The save", got)
	}
	var list clipList
	if w := ct.do(http.MethodGet, "/api/clips", ""); json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Clips) != 1 || list.Clips[0].Title != "The save" {
		t.Errorf("listing: %s", w.Body)
	}

	// Past the window, the creator is refused too and the control is gone.
	ct.now = ct.now.Add(renameWindow + time.Second)
	if w := ct.patch(clip.ID, "creator", `{"title":"Late"}`); w.Code != http.StatusForbidden {
		t.Errorf("past the window: %d %s", w.Code, w.Body)
	}
	if ct.fetch(t, clip.ID, "creator").CanRename {
		t.Error("the rename is offered past the window")
	}
}

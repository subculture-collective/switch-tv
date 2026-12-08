package vod

import (
	"encoding/json"
	"log"
	"mime"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"
)

// rename answers PATCH /api/clips/{id} with {"title": "..."}: only the viewer
// who made the clip may rename it, and only within renameWindow of making it.
func (c *Clips) rename(w http.ResponseWriter, r *http.Request) {
	h := c.vod
	userID, err := c.viewer(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if userID == "" {
		h.fail(w, r, &httpError{http.StatusUnauthorized, "sign in first"})
		return
	}
	clip, stored, err := c.load(r.Context(), r.PathValue("id"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	switch {
	case stored.hidden && stored.userID != userID:
		err = &httpError{http.StatusNotFound, "no such clip"}
	case stored.userID != userID:
		err = &httpError{http.StatusForbidden, "only the clip's creator can rename it"}
	case h.now().Sub(clip.CreatedAt) > renameWindow:
		err = &httpError{http.StatusForbidden, "a clip can be renamed only within 24 hours of making it"}
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		h.fail(w, r, &httpError{http.StatusUnsupportedMediaType, "send application/json"})
		return
	}
	var req struct {
		Title string `json:"title"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		h.fail(w, r, &httpError{http.StatusBadRequest, "invalid JSON body"})
		return
	}
	title := strings.TrimSpace(req.Title)
	switch {
	case title == "":
		err = &httpError{http.StatusBadRequest, "title: must not be empty"}
	case utf8.RuneCountInString(title) > maxTitle:
		err = &httpError{http.StatusBadRequest, "title: at most 100 characters"}
	case strings.ContainsFunc(title, unicode.IsControl):
		err = &httpError{http.StatusBadRequest, "title: no control characters"}
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if _, err := c.db.Exec(r.Context(), "UPDATE clips SET title = $2 WHERE id = $1", clip.ID, title); err != nil {
		h.fail(w, r, err)
		return
	}
	log.Printf("vod: user %s renamed clip %s", userID, clip.ID)
	clip.Title = title
	clip.CanRename = true
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(clip)
}

package qoe

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const session = `"session":"0123456789abcdef0123456789abcdef","broadcast":"alice.hang"`

func post(c *Collector, contentType, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/api/qoe", strings.NewReader(body))
	r.Header.Set("Content-Type", contentType)
	w := httptest.NewRecorder()
	c.ServeHTTP(w, r)
	return w
}

func newCollector() *Collector {
	c := New(func(*http.Request) string { return "192.0.2.1" })
	at := time.Unix(1_765_000_000, 0)
	c.now = func() time.Time { return at }
	return c
}

func TestCountsEveryKindOfEvent(t *testing.T) {
	c := newCollector()
	body := `{` + session + `,"events":[
		{"t":1,"type":"tier","tier":"live","reason":"start"},
		{"t":1,"type":"rung","tier":"live","rung":"720p","width":1280,"height":720,"bitrate":3000000},
		{"t":2,"type":"startup","tier":"live","ms":812},
		{"t":3,"type":"latency","tier":"live","ms":304,"target_ms":300},
		{"t":4,"type":"error","tier":"live","code":"connection","message":"no session","fatal":false},
		{"t":5,"type":"tier","tier":"fallback","reason":"stalls"},
		{"t":6,"type":"rebuffer","tier":"fallback","ms":0}
	]}`
	if w := post(c, "application/json; charset=utf-8", body); w.Code != http.StatusNoContent {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	got := c.Take()
	want := map[string]int{
		"tier live": 1, "rung live": 1, "startup live": 1, "latency live": 1,
		"error live": 1, "tier fallback": 1, "rebuffer fallback": 1,
	}
	if len(got) != len(want) {
		t.Fatalf("counts %v, want %v", got, want)
	}
	for k, n := range want {
		if got[k] != n {
			t.Errorf("%s: %d, want %d", k, got[k], n)
		}
	}
	if again := c.Take(); len(again) != 0 {
		t.Errorf("counts after Take: %v", again)
	}
}

func TestRefusesBadBatches(t *testing.T) {
	event := func(e string) string { return `{` + session + `,"events":[` + e + `]}` }
	for name, body := range map[string]string{
		"not JSON":       `{`,
		"unknown field":  `{` + session + `,"extra":1,"events":[{"t":1,"type":"startup","tier":"live","ms":1}]}`,
		"no session":     `{"broadcast":"a","events":[{"t":1,"type":"startup","tier":"live","ms":1}]}`,
		"no broadcast":   `{"session":"0123456789abcdef0123456789abcdef","events":[{"t":1,"type":"startup","tier":"live","ms":1}]}`,
		"no events":      `{` + session + `,"events":[]}`,
		"unknown type":   event(`{"t":1,"type":"bogus","tier":"live"}`),
		"unknown tier":   event(`{"t":1,"type":"startup","tier":"stage","ms":1}`),
		"no time":        event(`{"type":"startup","tier":"live","ms":1}`),
		"no ms":          event(`{"t":1,"type":"rebuffer","tier":"live"}`),
		"negative ms":    event(`{"t":1,"type":"startup","tier":"live","ms":-1}`),
		"hours of ms":    event(`{"t":1,"type":"startup","tier":"live","ms":3600001}`),
		"no target":      event(`{"t":1,"type":"latency","tier":"live","ms":300}`),
		"unknown reason": event(`{"t":1,"type":"tier","tier":"live","reason":"bored"}`),
		"no rung":        event(`{"t":1,"type":"rung","tier":"live"}`),
		"huge rung":      event(`{"t":1,"type":"rung","tier":"live","rung":"a","width":99999}`),
		"unknown code":   event(`{"t":1,"type":"error","tier":"live","code":"x","message":"m","fatal":true}`),
		"no fatal":       event(`{"t":1,"type":"error","tier":"live","code":"connection","message":"m"}`),
		"long message":   event(`{"t":1,"type":"error","tier":"live","code":"connection","fatal":true,"message":"` + strings.Repeat("x", 501) + `"}`),
		"101 events":     event(strings.TrimSuffix(strings.Repeat(`{"t":1,"type":"startup","tier":"live","ms":1},`, 101), ",")),
	} {
		if w := post(newCollector(), "application/json", body); w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", name, w.Code)
		}
	}
	c := newCollector()
	if w := post(c, "text/plain", event(`{"t":1,"type":"startup","tier":"live","ms":1}`)); w.Code != http.StatusUnsupportedMediaType {
		t.Errorf("text/plain: status %d, want 415", w.Code)
	}
	big := `{` + session + `,"events":[],"pad":"` + strings.Repeat("x", MaxBodyBytes) + `"}`
	if w := post(c, "application/json", big); w.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("over 32 KiB: status %d, want 413", w.Code)
	}
	if got := c.Take(); len(got) != 0 {
		t.Errorf("counted %v from refused batches", got)
	}
}

func TestLimitsBatchesPerAddress(t *testing.T) {
	c := newCollector()
	body := `{` + session + `,"events":[{"t":1,"type":"startup","tier":"live","ms":1}]}`
	for i := range sendBurst {
		if w := post(c, "application/json", body); w.Code != http.StatusNoContent {
			t.Fatalf("batch %d: status %d", i, w.Code)
		}
	}
	w := post(c, "application/json", body)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "1" {
		t.Fatalf("over the burst: status %d, Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
	if got := c.Take()["startup live"]; got != sendBurst {
		t.Errorf("counted %d, want %d", got, sendBurst)
	}
}

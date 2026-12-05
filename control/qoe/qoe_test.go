package qoe

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
	dto "github.com/prometheus/client_model/go"
)

const session = `"session":"0123456789abcdef0123456789abcdef","broadcast":"alice.hang"`

func post(c *Collector, contentType, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/api/qoe", strings.NewReader(body))
	r.Header.Set("Content-Type", contentType)
	w := httptest.NewRecorder()
	c.ServeHTTP(w, r)
	return w
}

// memory is a Store that keeps batches in memory, or fails with err.
type memory struct {
	mu      sync.Mutex
	batches []Batch
	err     error
}

func (m *memory) Save(_ context.Context, b Batch) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return m.err
	}
	m.batches = append(m.batches, b)
	return nil
}

func (m *memory) events() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, b := range m.batches {
		n += len(b.Events)
	}
	return n
}

func newCollector() (*Collector, *memory) {
	store := &memory{}
	c := New(func(*http.Request) string { return "192.0.2.1" }, store)
	at := time.Unix(1_765_000_000, 0)
	c.now = func() time.Time { return at }
	return c, store
}

// samples is how many observations a histogram has.
func samples(t *testing.T, o prometheus.Observer) uint64 {
	t.Helper()
	var m dto.Metric
	if err := o.(prometheus.Metric).Write(&m); err != nil {
		t.Fatal(err)
	}
	return m.GetHistogram().GetSampleCount()
}

func TestStoresAndMeasuresEveryKindOfEvent(t *testing.T) {
	c, store := newCollector()
	liveLatency, fallbackRebuffer := samples(t, latency.WithLabelValues("live")), samples(t, rebuffer.WithLabelValues("fallback"))
	stalls := testutil.ToFloat64(tierChanges.WithLabelValues("fallback", "stalls"))
	connection := testutil.ToFloat64(playerErrors.WithLabelValues("live", "connection", "false"))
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
	if n := store.events(); n != 7 {
		t.Errorf("stored %d events, want 7", n)
	}
	if n := samples(t, latency.WithLabelValues("live")) - liveLatency; n != 1 {
		t.Errorf("live latency readings: %d, want 1", n)
	}
	if n := samples(t, rebuffer.WithLabelValues("fallback")) - fallbackRebuffer; n != 1 {
		t.Errorf("fallback rebuffers: %d, want 1", n)
	}
	if n := testutil.ToFloat64(tierChanges.WithLabelValues("fallback", "stalls")) - stalls; n != 1 {
		t.Errorf("fallbacks for stalls: %v, want 1", n)
	}
	if n := testutil.ToFloat64(playerErrors.WithLabelValues("live", "connection", "false")) - connection; n != 1 {
		t.Errorf("connection errors: %v, want 1", n)
	}
}

func TestAnswers503WhenTheStoreFails(t *testing.T) {
	c, store := newCollector()
	store.err = errors.New("database down")
	body := `{` + session + `,"events":[{"t":1,"type":"startup","tier":"live","ms":1}]}`
	if w := post(c, "application/json", body); w.Code != http.StatusServiceUnavailable {
		t.Errorf("status %d, want 503", w.Code)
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
		"unknown tier":   event(`{"t":1,"type":"startup","tier":"webrtc","ms":1}`),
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
		c, _ := newCollector()
		if w := post(c, "application/json", body); w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", name, w.Code)
		}
	}
	c, store := newCollector()
	if w := post(c, "text/plain", event(`{"t":1,"type":"startup","tier":"live","ms":1}`)); w.Code != http.StatusUnsupportedMediaType {
		t.Errorf("text/plain: status %d, want 415", w.Code)
	}
	big := `{` + session + `,"events":[],"pad":"` + strings.Repeat("x", MaxBodyBytes) + `"}`
	if w := post(c, "application/json", big); w.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("over 32 KiB: status %d, want 413", w.Code)
	}
	if n := store.events(); n != 0 {
		t.Errorf("stored %d events from refused batches", n)
	}
}

func TestLimitsBatchesPerAddress(t *testing.T) {
	c, store := newCollector()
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
	if n := store.events(); n != sendBurst {
		t.Errorf("stored %d, want %d", n, sendBurst)
	}
}

func TestFrontRowEvents(t *testing.T) {
	ms := int64(180)
	b := Batch{Session: strings.Repeat("ab", 16), Broadcast: "alice.hang", Events: []Event{
		{T: 1, Type: "tier", Tier: "stage", Reason: "seat"},
		{T: 2, Type: "latency", Tier: "stage", Ms: &ms, TargetMs: &ms},
		{T: 3, Type: "tier", Tier: "live", Reason: "left"},
	}}
	if err := b.Check(); err != nil {
		t.Fatal(err)
	}
}

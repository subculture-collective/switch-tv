// Package qoe collects the quality-of-experience events that players send
// (web/player/qoe.ts): startup time, rebuffers, latency, tier, rung and errors.
// It checks each batch, limits how often one address may send, turns the events
// into Prometheus metrics and stores them in Postgres (store.go).
package qoe

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/subculture-collective/switch-tv/control/internal/ratelimit"
)

// Limits on one batch. A player sends at most 50 events at a time.
const (
	MaxBodyBytes  = 32 << 10
	MaxEvents     = 100
	maxMessage    = 500
	maxName       = 256
	maxDurationMs = 3_600_000
	maxPixels     = 16_384
	maxBitrate    = 1_000_000_000
)

// A player sends a batch every 10 s, and another when it has gathered 50
// events. Anyone can send, so one address may send 10 a second after a burst
// of 50: room for about 100 viewers behind one address.
const (
	sendEvery = 100 * time.Millisecond
	sendBurst = 50
)

var sessionPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// Batch is what a player sends.
type Batch struct {
	// A random ID the player makes for itself; it identifies no one.
	Session   string  `json:"session"`
	Broadcast string  `json:"broadcast"`
	Events    []Event `json:"events"`
}

// Event is one QoE event. Which fields are set depends on Type.
type Event struct {
	// Unix milliseconds, by the viewer's clock.
	T    int64  `json:"t"`
	Type string `json:"type"`
	// "stage" (the front row, in the Stage room), "live" (MoQ) or "fallback"
	// (LL-HLS).
	Tier string `json:"tier"`
	// startup and rebuffer: how long; latency: how far behind the live edge.
	Ms       *int64 `json:"ms,omitempty"`
	TargetMs *int64 `json:"target_ms,omitempty"`
	// tier: why the player is on it.
	Reason string `json:"reason,omitempty"`
	// rung: the rendition and what it declares.
	Rung    string `json:"rung,omitempty"`
	Width   int64  `json:"width,omitempty"`
	Height  int64  `json:"height,omitempty"`
	Bitrate int64  `json:"bitrate,omitempty"`
	// error
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Fatal   *bool  `json:"fatal,omitempty"`
}

var (
	tiers   = set("stage", "live", "fallback")
	reasons = set("start", "unsupported", "timeout", "error", "stalls", "retry", "seat", "left")
	codes   = set("unsupported", "connection")
)

func set(values ...string) map[string]bool {
	m := map[string]bool{}
	for _, v := range values {
		m[v] = true
	}
	return m
}

// Check reports the first thing wrong with a batch.
func (b Batch) Check() error {
	if !sessionPattern.MatchString(b.Session) {
		return errors.New("session: need 32 lower-case hex digits")
	}
	if b.Broadcast == "" || len(b.Broadcast) > maxName {
		return errors.New("broadcast: need a name")
	}
	if len(b.Events) == 0 || len(b.Events) > MaxEvents {
		return fmt.Errorf("events: need 1 to %d", MaxEvents)
	}
	for i, e := range b.Events {
		if err := e.check(); err != nil {
			return fmt.Errorf("events[%d]: %w", i, err)
		}
	}
	return nil
}

func (e Event) check() error {
	if e.T <= 0 {
		return errors.New("t: need Unix milliseconds")
	}
	if !tiers[e.Tier] {
		return errors.New("tier: need stage, live or fallback")
	}
	switch e.Type {
	case "startup", "rebuffer":
		return duration("ms", e.Ms)
	case "latency":
		if err := duration("ms", e.Ms); err != nil {
			return err
		}
		return duration("target_ms", e.TargetMs)
	case "tier":
		if !reasons[e.Reason] {
			return errors.New("reason: unknown")
		}
	case "rung":
		if e.Rung == "" || len(e.Rung) > maxName {
			return errors.New("rung: need an ID")
		}
		if e.Width < 0 || e.Width > maxPixels || e.Height < 0 || e.Height > maxPixels {
			return errors.New("width, height: out of range")
		}
		if e.Bitrate < 0 || e.Bitrate > maxBitrate {
			return errors.New("bitrate: out of range")
		}
	case "error":
		if !codes[e.Code] {
			return errors.New("code: need unsupported or connection")
		}
		if len(e.Message) > maxMessage {
			return fmt.Errorf("message: at most %d bytes", maxMessage)
		}
		if e.Fatal == nil {
			return errors.New("fatal: need true or false")
		}
	default:
		return errors.New("type: unknown")
	}
	return nil
}

func duration(name string, ms *int64) error {
	if ms == nil || *ms < 0 || *ms > maxDurationMs {
		return fmt.Errorf("%s: need 0 to %d", name, maxDurationMs)
	}
	return nil
}

// Store keeps the batches that pass.
type Store interface {
	Save(ctx context.Context, b Batch) error
}

// Collector serves POST /api/qoe.
type Collector struct {
	// clientIP is the address a request counts against.
	clientIP func(*http.Request) string
	limiter  *ratelimit.Limiter
	now      func() time.Time
	store    Store
}

// New makes a collector that limits requests by clientIP's address and saves
// batches in store, or only counts them with a nil store.
func New(clientIP func(*http.Request) string, store Store) *Collector {
	return &Collector{
		clientIP: clientIP,
		limiter:  ratelimit.New(sendEvery, sendBurst),
		now:      time.Now,
		store:    store,
	}
}

// ServeHTTP takes one batch: 204 when stored, 400 for a bad batch, 413 for a
// body over 32 KiB, 415 without the JSON media type, 429 over the limit and 503
// when the store fails.
func (c *Collector) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Requiring the JSON media type keeps plain HTML forms from posting here.
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "application/json" {
		batches.WithLabelValues("refused").Inc()
		writeError(w, http.StatusUnsupportedMediaType, "send application/json")
		return
	}
	if ok, wait := c.limiter.Allow(c.clientIP(r), c.now()); !ok {
		batches.WithLabelValues("limited").Inc()
		w.Header().Set("Retry-After", strconv.Itoa(int(wait/time.Second)+1))
		writeError(w, http.StatusTooManyRequests, "too many batches")
		return
	}
	var batch Batch
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, MaxBodyBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&batch); err != nil {
		batches.WithLabelValues("refused").Inc()
		if _, tooBig := errors.AsType[*http.MaxBytesError](err); tooBig {
			writeError(w, http.StatusRequestEntityTooLarge, "at most 32 KiB")
			return
		}
		writeError(w, http.StatusBadRequest, "send a QoE batch")
		return
	}
	if err := batch.Check(); err != nil {
		batches.WithLabelValues("refused").Inc()
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	observe(batch)
	if c.store != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		if err := c.store.Save(ctx, batch); err != nil {
			log.Printf("qoe: store a batch: %v", err)
			batches.WithLabelValues("failed").Inc()
			writeError(w, http.StatusServiceUnavailable, "cannot store QoE now")
			return
		}
	}
	batches.WithLabelValues("stored").Inc()
	w.WriteHeader(http.StatusNoContent)
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(map[string]string{"error": message}); err != nil {
		log.Printf("qoe: write reply: %v", err)
	}
}

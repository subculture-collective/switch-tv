package chat_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/centrifugal/centrifuge-go"

	"github.com/subculture-collective/switch-tv/control/chat"
)

const (
	loadConnections = 1000
	// loadSenders of the connections are accounts; each sends half a message a
	// second, under the per-user limit. The others are guests.
	loadSenders  = 100
	loadRate     = 50
	loadDuration = 60 * time.Second
)

// listener is one connection's measurements.
type listener struct {
	mu                 sync.Mutex
	latencies, gaps    []time.Duration
	delivered, dropped int
	last               time.Time
}

func (l *listener) receive(data []byte, at time.Time) error {
	var batch chat.Batch
	if err := json.Unmarshal(data, &batch); err != nil || batch.Type != "batch" {
		return fmt.Errorf("publication %q: %v", data, err)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.last.IsZero() {
		l.gaps = append(l.gaps, at.Sub(l.last))
	}
	l.last = at
	l.delivered += len(batch.Messages)
	l.dropped += batch.Dropped
	for _, msg := range batch.Messages {
		// The text is when the client sent the message.
		sent, err := strconv.ParseInt(msg.Text, 10, 64)
		if err != nil {
			return err
		}
		l.latencies = append(l.latencies, at.Sub(time.Unix(0, sent)))
	}
	return nil
}

// TestLoad sends 50 messages a second to a channel with 1,000 connections
// across two gateways, with the default limits and batching, and times each
// delivery from the sender's call to the other client's receipt. `make
// load-chat` runs it.
func TestLoad(t *testing.T) {
	if os.Getenv("CHAT_LOAD") == "" {
		t.Skip("a minute of load; run with make load-chat")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
	defer cancel()
	s := startStack(ctx, t, chat.Config{})

	const channel = "chat:load"
	listeners := make([]*listener, loadConnections)
	senders := make([]*member, loadSenders)
	var joining sync.WaitGroup
	slots := make(chan struct{}, 50)
	for i := range loadConnections {
		slots <- struct{}{}
		joining.Go(func() {
			defer func() { <-slots }()
			who := guest()
			if i < loadSenders {
				who = viewer(fmt.Sprintf("sender%d", i))
			}
			l := &listener{}
			listeners[i] = l
			m := connect(t, s.gateways[i%len(s.gateways)], who, channel)
			if m == nil {
				return
			}
			if err := subscribe(ctx, t, m.client, channel, func(sub *centrifuge.Subscription) {
				sub.OnPublication(func(e centrifuge.PublicationEvent) {
					if err := l.receive(e.Data, time.Now()); err != nil {
						t.Error(err)
					}
				})
			}); err != nil {
				t.Errorf("connection %d: %v", i, err)
				return
			}
			if i < loadSenders {
				senders[i] = m
			}
		})
	}
	joining.Wait()
	if t.Failed() {
		t.FailNow()
	}
	t.Logf("%d connections on %d gateways, %d of them senders", loadConnections, len(s.gateways), loadSenders)

	var sending sync.WaitGroup
	ticker := time.NewTicker(time.Second / loadRate)
	defer ticker.Stop()
	const total = loadRate * int(loadDuration/time.Second)
	start := time.Now()
	for i := range total {
		<-ticker.C
		sending.Go(func() {
			text := strconv.FormatInt(time.Now().UnixNano(), 10)
			if err := senders[i%loadSenders].call(ctx, t, "chat:send", map[string]any{"text": text}, nil); err != nil {
				t.Errorf("send %d: %v", i, err)
			}
		})
	}
	took := time.Since(start)
	sending.Wait()
	time.Sleep(2 * time.Second) // For the last batch to arrive everywhere.

	var latencies, gaps []time.Duration
	var delivered, dropped, short int
	for _, l := range listeners {
		l.mu.Lock()
		latencies = append(latencies, l.latencies...)
		gaps = append(gaps, l.gaps...)
		delivered += l.delivered
		dropped += l.dropped
		if l.delivered+l.dropped != total {
			short++
		}
		l.mu.Unlock()
	}
	if len(latencies) == 0 || len(gaps) == 0 {
		t.Fatal("nothing was delivered")
	}
	slices.Sort(latencies)
	slices.Sort(gaps)
	at := func(sorted []time.Duration, p float64) time.Duration {
		return sorted[int(p*float64(len(sorted)-1))].Round(100 * time.Microsecond)
	}
	t.Logf("sent %d messages in %v (%.1f a second), on %d CPUs", total, took.Round(time.Millisecond), float64(total)/took.Seconds(), runtime.NumCPU())
	t.Logf("per connection: %.1f delivered (%.1f a second) and %.1f dropped",
		float64(delivered)/loadConnections, float64(delivered)/loadConnections/took.Seconds(), float64(dropped)/loadConnections)
	t.Logf("connections whose delivered + dropped differ from the %d sent: %d", total, short)
	t.Logf("delivery, %d samples: p50 %v, p95 %v, p99 %v, p99.9 %v, max %v", len(latencies),
		at(latencies, 0.5), at(latencies, 0.95), at(latencies, 0.99), at(latencies, 0.999), at(latencies, 1))
	t.Logf("gap between batches, %d samples: p1 %v, p50 %v, p99 %v, max %v", len(gaps),
		at(gaps, 0.01), at(gaps, 0.5), at(gaps, 0.99), at(gaps, 1))
	if slowest := latencies[len(latencies)-1]; slowest > maxDelivery {
		t.Errorf("slowest delivery %v, want at most %v", slowest, maxDelivery)
	}
	if short > 0 {
		t.Errorf("%d connections did not account for every message", short)
	}
}

package chat_test

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/subculture-collective/switch-tv/control/chat"
)

// TestBusyChannel sends 100 messages a second to a channel that delivers the
// default 30, and then 10 a second.
func TestBusyChannel(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, chat.Config{UserBurst: 1000})
	sender := join(ctx, t, s.gateways[0], viewer("alice"), "chat:busy")
	reader := join(ctx, t, s.gateways[1], guest(), "chat:busy")

	// flood sends n messages, one every gap, and returns the batches the reader
	// got and how long the sending took.
	flood := func(n int, gap time.Duration) ([]received, time.Duration) {
		t.Helper()
		var sending sync.WaitGroup
		ticker := time.NewTicker(gap)
		defer ticker.Stop()
		start := time.Now()
		for i := range n {
			<-ticker.C
			sending.Go(func() {
				if err := sender.call(ctx, t, "chat:send", map[string]any{"text": fmt.Sprint(i)}, nil); err != nil {
					t.Errorf("send %d: %v", i, err)
				}
			})
		}
		sending.Wait()
		took := time.Since(start)
		var batches []received
		for accounted := 0; accounted < n; {
			select {
			case got := <-reader.batches:
				batches = append(batches, got)
				accounted += len(got.batch.Messages) + got.batch.Dropped
				if accounted > n {
					t.Fatalf("batches account for %d messages, %d were sent", accounted, n)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("batches account for %d of %d messages", accounted, n)
			}
		}
		return batches, took
	}
	count := func(batches []received) (delivered, dropped int) {
		for _, got := range batches {
			delivered += len(got.batch.Messages)
			dropped += got.batch.Dropped
		}
		return delivered, dropped
	}

	batches, took := flood(300, 10*time.Millisecond)
	delivered, dropped := count(batches)
	var gaps []time.Duration
	for i := 1; i < len(batches); i++ {
		gaps = append(gaps, batches[i].at.Sub(batches[i-1].at))
	}
	slices.Sort(gaps)
	median := gaps[len(gaps)/2]
	t.Logf("100 messages a second: %d delivered, %d dropped in %v; %d batches, gaps %v / %v / %v",
		delivered, dropped, took.Round(time.Millisecond), len(batches), gaps[0], median, gaps[len(gaps)-1])
	// A second's worth at once, then 30 a second, up to the last batch.
	if most := 30 + int(30*(took+chat.MaxBatchInterval).Seconds()) + 1; delivered > most {
		t.Errorf("%d delivered, want at most %d", delivered, most)
	}
	if least := int(30 * took.Seconds()); delivered < least {
		t.Errorf("%d delivered, want at least %d", delivered, least)
	}
	// The gaps are timed on arrival, so single ones jitter.
	if median < chat.MinBatchInterval || median > chat.MaxBatchInterval {
		t.Errorf("median gap between batches %v, want %v to %v", median, chat.MinBatchInterval, chat.MaxBatchInterval)
	}
	// Every accepted message is in history, sampled or not.
	history := reader.history(ctx, t).Messages
	if len(history) != chat.HistorySize {
		t.Fatalf("history holds %d messages, want %d", len(history), chat.HistorySize)
	}

	time.Sleep(1100 * time.Millisecond) // The channel may burst again.
	batches, _ = flood(20, 100*time.Millisecond)
	if delivered, dropped := count(batches); delivered != 20 || dropped != 0 {
		t.Errorf("10 messages a second: %d delivered and %d dropped, want all 20", delivered, dropped)
	}
}

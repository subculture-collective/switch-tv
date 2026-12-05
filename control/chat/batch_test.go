package chat

import (
	"slices"
	"strconv"
	"testing"
	"time"
)

func TestBatcher(t *testing.T) {
	const interval = 200 * time.Millisecond
	b := newBatcher(30)
	now := time.Unix(1_000_000, 0)
	next := 0
	// add queues n messages numbered in order.
	add := func(stream string, n int) {
		for range n {
			next++
			b.add(stream, Message{ID: strconv.Itoa(next)}, now)
		}
	}
	// flush moves to the next interval and returns the batches by stream.
	flush := func() map[string]Batch {
		t.Helper()
		now = now.Add(interval)
		got := map[string]Batch{}
		b.flush(now, func(stream string, batch Batch) {
			if batch.Type != "batch" || batch.Channel != "chat:"+stream {
				t.Fatalf("batch = %+v", batch)
			}
			if !slices.IsSortedFunc(batch.Messages, func(a, b Message) int {
				x, _ := strconv.Atoi(a.ID)
				y, _ := strconv.Atoi(b.ID)
				return x - y
			}) {
				t.Fatalf("batch out of order: %+v", batch.Messages)
			}
			got[stream] = batch
		})
		return got
	}
	check := func(what string, batch Batch, delivered, dropped int) {
		t.Helper()
		if len(batch.Messages) != delivered || batch.Dropped != dropped {
			t.Fatalf("%s: %d delivered and %d dropped, want %d and %d", what, len(batch.Messages), batch.Dropped, delivered, dropped)
		}
	}

	// Under the rate, everything goes through; channels are counted apart.
	for range 20 {
		add("quiet", 6) // 30 a second
		add("quieter", 1)
		got := flush()
		check("at the rate", got["quiet"], 6, 0)
		check("under the rate", got["quieter"], 1, 0)
	}
	if got := flush(); len(got) != 0 {
		t.Fatalf("empty batches: %+v", got)
	}

	// A burst gets a second's worth, then the rate: 6 of every 20.
	add("busy", 100)
	check("burst", flush()["busy"], 30, 70)
	for range 10 {
		add("busy", 20)
		check("over the rate", flush()["busy"], 6, 14)
	}

	// A deleted message leaves the batch it waits in, uncounted.
	add("busy", 3)
	b.remove("busy", strconv.Itoa(next-1))
	check("after a deletion", flush()["busy"], 2, 0)

	// Idle channels are forgotten once they could burst again.
	for range 5 {
		flush()
	}
	if len(b.channels) != 0 {
		t.Fatalf("%d channels remembered, want none", len(b.channels))
	}
}

func TestBatchIntervalBounds(t *testing.T) {
	for interval, ok := range map[time.Duration]bool{
		0: true, 100 * time.Millisecond: true, 250 * time.Millisecond: true,
		99 * time.Millisecond: false, 251 * time.Millisecond: false, -time.Second: false,
	} {
		if _, err := newService(Config{BatchInterval: interval}); (err == nil) != ok {
			t.Errorf("batch interval %v: %v", interval, err)
		}
	}
}

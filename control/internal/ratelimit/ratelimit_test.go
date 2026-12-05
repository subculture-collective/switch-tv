package ratelimit

import (
	"testing"
	"time"
)

func TestLimiter(t *testing.T) {
	l := New(time.Minute, 2)
	now := time.Unix(1_000_000, 0)
	for i, want := range []bool{true, true, false} {
		if ok, _ := l.Allow("a", now); ok != want {
			t.Fatalf("attempt %d allowed = %v, want %v", i+1, ok, want)
		}
	}
	if ok, wait := l.Allow("a", now); ok || wait <= 0 || wait > time.Minute {
		t.Fatalf("refused attempt: allowed = %v, wait %v", ok, wait)
	}
	if ok, _ := l.Allow("b", now); !ok {
		t.Fatal("another key was limited")
	}
	if ok, _ := l.Allow("a", now.Add(time.Minute)); !ok {
		t.Fatal("no token after the interval")
	}
	// Idle buckets are dropped.
	l.Allow("c", now.Add(time.Hour))
	if len(l.buckets) != 1 {
		t.Fatalf("%d buckets after an hour, want 1", len(l.buckets))
	}
}

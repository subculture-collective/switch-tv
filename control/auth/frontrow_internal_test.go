package auth

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestFrontRowLeases(t *testing.T) {
	f := newFrontRow(StageConfig{})
	now := time.Unix(1_800_000_000, 0)
	a := f.take("alice", 2, now)
	b := f.take("alice", 2, now.Add(10*time.Second))
	if a == "" || b == "" || f.take("alice", 2, now) != "" {
		t.Fatal("the cap of 2 did not hold")
	}
	if f.take("bob", 2, now) == "" {
		t.Fatal("another room shares alice's seats")
	}
	// a is renewed just before its lease ends; b is not, and lapses.
	if !f.renew(a, now.Add(frontRowLease-time.Second)) {
		t.Fatal("renewal refused")
	}
	later := now.Add(10*time.Second + frontRowLease)
	if got := f.free("alice", 2, later); got != 1 {
		t.Fatalf("free after b lapsed = %d", got)
	}
	if f.renew(b, later) {
		t.Fatal("renewed a lapsed seat")
	}
	f.release(a)
	if got := f.free("alice", 2, later); got != 2 {
		t.Fatalf("free after a left = %d", got)
	}
	// bob's seat lapsed too, and nothing is left behind.
	if len(f.taken) != 0 || len(f.seats) != 0 {
		t.Fatalf("left behind: %v, %d seats", f.taken, len(f.seats))
	}
}

func TestFrontRowLiveRooms(t *testing.T) {
	f := newFrontRow(StageConfig{})
	calls := 0
	var fail error
	f.liveRead = func(context.Context) (map[string]bool, error) {
		calls++
		return map[string]bool{"alice": true}, fail
	}
	now := time.Unix(1_800_000_000, 0)
	if !f.isLive(t.Context(), "alice", now) || f.isLive(t.Context(), "bob", now.Add(time.Second)) || calls != 1 {
		t.Fatalf("calls = %d", calls)
	}
	fail = errors.New("down")
	f.liveRead = func(context.Context) (map[string]bool, error) { calls++; return nil, fail }
	if f.isLive(t.Context(), "alice", now.Add(liveRoomsFresh)) || calls != 2 {
		t.Fatalf("live while LiveKit is down; calls = %d", calls)
	}
}

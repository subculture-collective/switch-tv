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
	a, _ := f.take("alice", "10.0.0.1", 2, now)
	b, _ := f.take("alice", "10.0.0.2", 2, now.Add(10*time.Second))
	if _, err := f.take("alice", "10.0.0.3", 2, now); a == "" || b == "" || err != errFrontRowFull {
		t.Fatal("the cap of 2 did not hold")
	}
	if id, _ := f.take("bob", "10.0.0.1", 2, now); id == "" {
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

func TestFrontRowSeatsPerAddress(t *testing.T) {
	f := newFrontRow(StageConfig{})
	now := time.Unix(1_800_000_000, 0)
	var ids []string
	for range frontRowSeatsPerIP {
		id, err := f.take("alice", "10.0.0.1", 5, now)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if _, err := f.take("alice", "10.0.0.1", 5, now); err != errFrontRowSeats {
		t.Fatalf("a third seat for one address: %v", err)
	}
	if _, err := f.take("alice", "10.0.0.2", 5, now); err != nil {
		t.Fatalf("another address was refused: %v", err)
	}
	if _, err := f.take("bob", "10.0.0.1", 5, now); err != nil {
		t.Fatalf("the cap spilled into another room: %v", err)
	}
	// Giving one back, or letting one lapse, frees a seat for that address.
	f.release(ids[0])
	if _, err := f.take("alice", "10.0.0.1", 5, now); err != nil {
		t.Fatalf("after a release: %v", err)
	}
	if _, err := f.take("alice", "10.0.0.1", 5, now.Add(frontRowLease)); err != nil {
		t.Fatalf("after the leases lapsed: %v", err)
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

package chat_test

import (
	"context"
	"fmt"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/subculture-collective/zaal/control/chat"
)

// replayAll follows chat:replay's pages from fromMS to toMS.
func (m *member) replayAll(ctx context.Context, t *testing.T, fromMS, toMS int64) (messages []chat.Message, pages int) {
	t.Helper()
	var after uint64
	for {
		var page chat.Replay
		m.rpc(ctx, t, "chat:replay", map[string]any{"from_ms": fromMS, "to_ms": toMS, "after": after}, &page)
		messages = append(messages, page.Messages...)
		pages++
		if page.Next == 0 {
			return messages, pages
		}
		after = page.Next
	}
}

// TestReplay covers what a recording's chat replay reads: every message of a
// stretch of time, past the history's 50, without deleted ones, to guests.
func TestReplay(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	// More than a page, from one sender.
	s := startStack(ctx, t, chat.Config{UserBurst: 2 * chat.ReplayPage, BatchRate: 1000})
	alice := join(ctx, t, s.gateways[0], viewer("alice"), "chat:replay.hang")
	mod := join(ctx, t, s.gateways[1], moderator("mod"), "chat:replay.hang")
	guest := join(ctx, t, s.gateways[1], guest(), "chat:replay.hang")
	elsewhere := join(ctx, t, s.gateways[0], viewer("alice"), "chat:other.hang")

	before := alice.send(ctx, t, "before the recording")
	time.Sleep(5 * time.Millisecond)
	var during []chat.Message
	for i := range chat.ReplayPage + chat.HistorySize {
		during = append(during, alice.send(ctx, t, fmt.Sprintf("during %d", i)))
	}
	elsewhere.send(ctx, t, "in another channel")
	time.Sleep(5 * time.Millisecond)
	after := alice.send(ctx, t, "after the recording")
	from, to := during[0].ReceivedAtMS, during[len(during)-1].ReceivedAtMS
	if before.ReceivedAtMS >= from || after.ReceivedAtMS <= to {
		t.Fatalf("messages share milliseconds: %d %d %d %d", before.ReceivedAtMS, from, to, after.ReceivedAtMS)
	}

	got, pages := guest.replayAll(ctx, t, from, to)
	if !reflect.DeepEqual(got, during) || pages != 2 {
		t.Fatalf("replay = %d messages in %d pages, want the %d sent in 2", len(got), pages, len(during))
	}

	// A deleted message is gone from the replay too.
	mod.rpc(ctx, t, "chat:delete", map[string]any{"id": during[3].ID}, nil)
	got, _ = guest.replayAll(ctx, t, from, during[10].ReceivedAtMS)
	want := slices.Delete(slices.Clone(during[:11]), 3, 4)
	// Messages of the same millisecond as the last one asked for are in too.
	for _, m := range during[11:] {
		if m.ReceivedAtMS == during[10].ReceivedAtMS {
			want = append(want, m)
		}
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("replay after a deletion = %d messages, want %d", len(got), len(want))
	}

	for _, bad := range []map[string]any{
		{"from_ms": 0, "to_ms": to},
		{"from_ms": to, "to_ms": from},
		{"from_ms": from, "to_ms": from + (49 * time.Hour).Milliseconds()},
	} {
		guest.refused(ctx, t, "chat:replay", bad, 400, "need from_ms before to_ms")
	}
	guest.refused(ctx, t, "chat:replay", map[string]any{"channel": "chat:a b", "from_ms": from, "to_ms": to}, 400, "invalid channel")
}

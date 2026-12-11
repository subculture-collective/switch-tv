package chat_test

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/subculture-collective/zaal/control/chat"
)

func (m *member) card(ctx context.Context, t *testing.T, fields map[string]any) chat.Card {
	t.Helper()
	var card chat.Card
	m.rpc(ctx, t, "chat:card", fields, &card)
	return card
}

// TestCard lists a user's latest messages in one channel to anyone, by account
// or by name, without deleted or held ones.
func TestCard(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, unlimited)
	const channel = "chat:card.hang"
	alice := join(ctx, t, s.gateways[0], viewer("alice"), channel)
	bob := join(ctx, t, s.gateways[1], viewer("bob"), channel)
	mod := join(ctx, t, s.gateways[1], moderator("mod"), channel)
	guest := join(ctx, t, s.gateways[0], guest(), channel)
	elsewhere := join(ctx, t, s.gateways[0], viewer("alice"), "chat:card.other")

	var sent []chat.Message
	for i := range chat.CardSize + 5 {
		sent = append(sent, alice.send(ctx, t, fmt.Sprintf("alice %d", i)))
	}
	bob.send(ctx, t, "bob here")
	elsewhere.send(ctx, t, "alice elsewhere")
	mod.rpc(ctx, t, "chat:delete", map[string]any{"id": sent[22].ID}, nil)
	mod.rpc(ctx, t, "chat:links", map[string]any{"hold": true}, nil)
	if held := alice.send(ctx, t, "see example.com"); !held.Pending {
		t.Fatalf("message with a link = %+v, want it held", held)
	}

	// The latest 20, newest first, none deleted or held, and only alice's.
	want := slices.Clone(sent)
	want = slices.Delete(want, 22, 23)
	want = want[len(want)-chat.CardSize:]
	slices.Reverse(want)
	for who, fields := range map[string]map[string]any{
		"id":   {"user_id": "user-alice"},
		"name": {"name": "ALICE"},
	} {
		got := guest.card(ctx, t, fields)
		if got.UserID != "user-alice" || len(got.Messages) != chat.CardSize {
			t.Fatalf("card by %s = %q with %d messages, want user-alice and %d", who, got.UserID, len(got.Messages), chat.CardSize)
		}
		for i, msg := range got.Messages {
			if msg.ID != want[i].ID {
				t.Fatalf("card by %s: message %d = %q, want %q", who, i, msg.Text, want[i].Text)
			}
		}
	}
	if got := guest.card(ctx, t, map[string]any{"name": "nobody"}); got.UserID != "" || len(got.Messages) != 0 {
		t.Fatalf("card of an unknown name = %+v, want it empty", got)
	}

	for name, fields := range map[string]map[string]any{
		"both":     {"user_id": "user-alice", "name": "alice"},
		"neither":  {},
		"bad id":   {"user_id": "a.b"},
		"wildcard": {"user_id": "*"},
	} {
		if err := guest.call(ctx, t, "chat:card", fields, nil); err == nil {
			t.Errorf("card with %s was answered", name)
		}
	}
	guest.refused(ctx, t, "chat:card", map[string]any{"channel": "chat:bad channel", "user_id": "user-alice"}, 400, "invalid channel")
	// The moderator call stays moderators'.
	guest.refused(ctx, t, "chat:user", map[string]any{"user_id": "user-alice"}, 403, "only moderators")
}

// TestCardRateLimit counts a viewer's cards apart from their messages, and a
// guest's by connection.
func TestCardRateLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, chat.Config{UserBurst: 3, UserInterval: time.Hour, BatchRate: 1000})
	const channel = "chat:card.limit"
	alice := join(ctx, t, s.gateways[0], viewer("alice"), channel)
	one := join(ctx, t, s.gateways[0], guest(), channel)
	two := join(ctx, t, s.gateways[1], guest(), channel)

	ask := map[string]any{"user_id": "user-alice"}
	for range 3 {
		alice.card(ctx, t, ask)
	}
	alice.refused(ctx, t, "chat:card", ask, 429, "opening cards too fast")
	// Cards left the sending allowance alone.
	alice.send(ctx, t, "still here")
	for range 3 {
		one.card(ctx, t, ask)
	}
	one.refused(ctx, t, "chat:card", ask, 429, "opening cards too fast")
	two.card(ctx, t, ask)
}

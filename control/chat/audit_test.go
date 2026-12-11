package chat_test

import (
	"context"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/subculture-collective/zaal/control/chat"
)

func admin(name string) account { return account{name, "admin"} }

// TestModeratorConsole covers what the console reads: a user's messages and the
// actions against them for moderators, and the audit log for admins.
func TestModeratorConsole(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, unlimited)
	alice := join(ctx, t, s.gateways[0], viewer("alice"), "chat:console")
	elsewhere := join(ctx, t, s.gateways[0], viewer("alice"), "chat:console.other")
	bob := join(ctx, t, s.gateways[1], viewer("bob"), "chat:console")
	mod := join(ctx, t, s.gateways[1], moderator("mod"), "chat:console")
	boss := join(ctx, t, s.gateways[0], admin("boss"), "chat:console")

	first := alice.send(ctx, t, "first")
	other := elsewhere.send(ctx, t, "in another channel")
	bob.send(ctx, t, "not alice")
	unwanted := alice.send(ctx, t, "unwanted")

	// Only moderators read a user's history, and only admins the audit log.
	for _, m := range []*member{alice, bob} {
		m.refused(ctx, t, "chat:user", map[string]any{"user_id": alice.id}, 403, "only moderators")
		m.refused(ctx, t, "chat:audit", nil, 403, "only admins")
	}
	join(ctx, t, s.gateways[1], guest(), "chat:console").refused(ctx, t, "chat:user", map[string]any{"user_id": alice.id}, 403, "only moderators")
	mod.refused(ctx, t, "chat:audit", nil, 403, "only admins")
	mod.refused(ctx, t, "chat:user", map[string]any{"user_id": "not a user"}, 400, "invalid user id")

	var history chat.UserHistory
	mod.rpc(ctx, t, "chat:user", map[string]any{"user_id": alice.id}, &history)
	if want := []chat.Message{unwanted, other, first}; !reflect.DeepEqual(history.Messages, want) || len(history.Actions) != 0 {
		t.Fatalf("alice's history = %+v, want messages %+v and no actions", history, want)
	}

	start := time.Now().UnixMilli()
	mod.rpc(ctx, t, "chat:delete", map[string]any{"id": unwanted.ID}, nil)
	mod.rpc(ctx, t, "chat:timeout", map[string]any{"user_id": alice.id, "seconds": 60}, nil)
	boss.rpc(ctx, t, "chat:ban", map[string]any{"user_id": alice.id}, nil)
	mod.rpc(ctx, t, "chat:unban", map[string]any{"user_id": alice.id}, nil)
	// In another channel, so bob can send freely below.
	mod.rpc(ctx, t, "chat:slow", map[string]any{"channel": "chat:console.slow", "seconds": 5}, nil)

	boss.rpc(ctx, t, "chat:user", map[string]any{"user_id": alice.id}, &history)
	if want := []chat.Message{other, first}; !reflect.DeepEqual(history.Messages, want) {
		t.Fatalf("alice's messages after the deletion = %+v, want %+v", history.Messages, want)
	}
	var got []string
	for _, a := range history.Actions {
		got = append(got, fmt.Sprintf("%s by %s against %s (%s) in %s", a.Type, a.Moderator, a.User, a.UserID, a.Channel))
		if a.AtMS < start || a.AtMS > time.Now().UnixMilli() || a.ModeratorID != "user-"+a.Moderator || a.Seq == 0 {
			t.Errorf("action %+v: want who, when and its place in the log", a)
		}
	}
	against := " against alice (" + alice.id + ") in chat:console"
	want := []string{"unban by mod" + against, "ban by boss" + against, "timeout by mod" + against, "delete by mod" + against}
	if !slices.Equal(got, want) {
		t.Fatalf("actions against alice =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if history.Actions[3].ID != unwanted.ID || history.Actions[2].UntilMS < start+60_000 {
		t.Fatalf("actions %+v do not say which message or until when", history.Actions)
	}

	var log chat.AuditLog
	boss.rpc(ctx, t, "chat:audit", nil, &log)
	if len(log.Actions) != 5 || log.Before != 0 {
		t.Fatalf("audit log = %+v, want the 5 actions on one page", log)
	}
	if slow := log.Actions[0]; slow.Type != "slow" || *slow.SlowSeconds != 5 || slow.Moderator != "mod" || slow.UserID != "" || slow.Channel != "chat:console.slow" {
		t.Fatalf("latest entry = %+v, want mod's slow mode", slow)
	}
	if !slices.EqualFunc(log.Actions[1:], history.Actions, func(a, b chat.Action) bool { return a.Seq == b.Seq && a.Type == b.Type }) {
		t.Fatalf("audit log = %+v, want slow mode and then %+v", log.Actions, history.Actions)
	}

	t.Run("deleting a message the channel's log no longer has", func(t *testing.T) {
		old := alice.send(ctx, t, "old")
		for i := range chat.HistorySize {
			bob.send(ctx, t, fmt.Sprintf("newer %d", i))
		}
		// Without the user, only screens can drop it.
		var done chat.Event
		mod.rpc(ctx, t, "chat:delete", map[string]any{"id": old.ID}, &done)
		if done.UserID != "" {
			t.Fatalf("deletion = %+v, want no user", done)
		}
		mod.rpc(ctx, t, "chat:user", map[string]any{"user_id": alice.id}, &history)
		if !reflect.DeepEqual(history.Messages[0], old) {
			t.Fatalf("alice's latest message = %+v, want %+v", history.Messages[0], old)
		}
		// Naming another user, or the wrong channel, finds nothing.
		mod.rpc(ctx, t, "chat:delete", map[string]any{"id": old.ID, "user_id": bob.id}, &done)
		elsewhere.rpc(ctx, t, "chat:send", map[string]any{"text": "keeps it"}, nil)
		var mistaken chat.Event
		mod.rpc(ctx, t, "chat:delete", map[string]any{"channel": "chat:console.other", "id": old.ID, "user_id": alice.id}, &mistaken)
		if done.UserID != "" || mistaken.UserID != "" {
			t.Fatalf("deletions = %+v and %+v, want no user", done, mistaken)
		}
		mod.rpc(ctx, t, "chat:delete", map[string]any{"id": old.ID, "user_id": alice.id}, &done)
		if done.UserID != alice.id {
			t.Fatalf("deletion = %+v, want alice's", done)
		}
		mod.rpc(ctx, t, "chat:user", map[string]any{"user_id": alice.id}, &history)
		if slices.ContainsFunc(history.Messages, func(m chat.Message) bool { return m.ID == old.ID }) {
			t.Fatalf("alice's messages %+v still hold %+v", history.Messages, old)
		}
		if a := history.Actions[0]; a.Type != "delete" || a.ID != old.ID || a.User != "alice" {
			t.Fatalf("latest action against alice = %+v", a)
		}
	})

	t.Run("pages", func(t *testing.T) {
		// 7 entries so far, and enough slow mode changes for two pages.
		for i := range chat.AuditPage {
			mod.rpc(ctx, t, "chat:slow", map[string]any{"channel": "chat:console.slow", "seconds": i % 2}, nil)
		}
		var latest, older chat.AuditLog
		boss.rpc(ctx, t, "chat:audit", nil, &latest)
		boss.rpc(ctx, t, "chat:audit", map[string]any{"before": latest.Before}, &older)
		if len(latest.Actions) != chat.AuditPage || len(older.Actions) != 9 || older.Before != 0 {
			t.Fatalf("pages of %d and %d entries, then %d; want %d, 9 and none",
				len(latest.Actions), len(older.Actions), older.Before, chat.AuditPage)
		}
		all := append(latest.Actions, older.Actions...)
		for i, a := range all[1:] {
			if a.Seq != all[i].Seq-1 {
				t.Fatalf("entry %d is %d after %d", i+1, a.Seq, all[i].Seq)
			}
		}
		if a := all[len(all)-1]; a.Type != "delete" || a.ID != unwanted.ID {
			t.Fatalf("oldest entry = %+v, want the first deletion", a)
		}
	})
}

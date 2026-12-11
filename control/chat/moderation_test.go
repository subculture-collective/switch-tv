package chat_test

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go/jetstream"

	"github.com/subculture-collective/zaal/control/chat"
)

// TestModeration covers each moderator action and limit through two gateways.
// Each subtest has a channel of its own; the senders' rate limit is out of the
// way, and TestUserRateLimit covers it.
func TestModeration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	config := unlimited
	config.Blocklist = []string{"spam", "buy followers"}
	s := startStack(ctx, t, config)

	// room joins two viewers and a moderator, across both gateways.
	room := func(t *testing.T, channel string) (alice, bob, mod *member) {
		return join(ctx, t, s.gateways[0], viewer("alice"), channel),
			join(ctx, t, s.gateways[1], viewer("bob"), channel),
			join(ctx, t, s.gateways[1], moderator("mod"), channel)
	}

	t.Run("blocked term", func(t *testing.T) {
		alice, bob, _ := room(t, "chat:blocked")
		alice.refused(ctx, t, "chat:send", map[string]any{"text": "Buy FOLLOWERS now!"}, 422, "your message contains a blocked term")
		// Moderators are held to the list too.
		mod := join(ctx, t, s.gateways[0], moderator("mod"), "chat:blocked")
		mod.refused(ctx, t, "chat:send", map[string]any{"text": "spam"}, 422, "blocked term")

		// Only the sender heard of it: the next thing anyone gets is the next message.
		next := alice.send(ctx, t, "a spammer is not on the list")
		for _, m := range []*member{alice, bob, mod} {
			if got := m.next(ctx, t).msg; !reflect.DeepEqual(got, next) {
				t.Fatalf("%s got %+v, want only %+v", m.name, got, next)
			}
		}
		if got := bob.history(ctx, t).Messages; !reflect.DeepEqual(got, []chat.Message{next}) {
			t.Fatalf("history = %+v, want only %+v", got, next)
		}
	})

	t.Run("delete", func(t *testing.T) {
		alice, bob, mod := room(t, "chat:delete")
		watcher := join(ctx, t, s.gateways[0], guest(), "chat:delete")
		before := alice.send(ctx, t, "before")
		unwanted := alice.send(ctx, t, "my home address is 12 Example Street")
		after := bob.send(ctx, t, "after")

		bob.refused(ctx, t, "chat:delete", map[string]any{"id": unwanted.ID}, 403, "only moderators")
		watcher.refused(ctx, t, "chat:delete", map[string]any{"id": unwanted.ID}, 403, "only moderators")
		var done chat.Event
		mod.rpc(ctx, t, "chat:delete", map[string]any{"id": unwanted.ID}, &done)

		for _, m := range []*member{alice, bob, mod, watcher} {
			got := m.nextEvent(ctx, t)
			if got != done || got.Type != "delete" || got.ID != unwanted.ID || got.Channel != "chat:delete" {
				t.Fatalf("%s got %+v, want the deletion of %s", m.name, got, unwanted.ID)
			}
		}
		for _, m := range []*member{alice, watcher, join(ctx, t, s.gateways[1], guest(), "chat:delete")} {
			history := m.history(ctx, t)
			if !reflect.DeepEqual(history.Messages, []chat.Message{before, after}) {
				t.Fatalf("history = %+v, want %+v and %+v", history.Messages, before, after)
			}
			if !slices.Equal(history.Deleted, []string{unwanted.ID}) {
				t.Fatalf("history lists deletions %v, want %s", history.Deleted, unwanted.ID)
			}
		}
		// The log no longer holds the text at all.
		for _, data := range stored(ctx, t, s, "chatlog.delete") {
			if strings.Contains(data, "Example Street") {
				t.Fatalf("the log still holds %s", data)
			}
		}
		if got := len(stored(ctx, t, s, "chatlog.delete")); got != 2 {
			t.Fatalf("the log holds %d messages, want 2", got)
		}
		// A message the log no longer has can still be removed from screens.
		mod.rpc(ctx, t, "chat:delete", map[string]any{"id": unwanted.ID}, nil)
		if got := bob.nextEvent(ctx, t); got.ID != unwanted.ID {
			t.Fatalf("second deletion = %+v", got)
		}
	})

	t.Run("time-out", func(t *testing.T) {
		alice, bob, mod := room(t, "chat:timeout")
		elsewhere := join(ctx, t, s.gateways[0], viewer("alice"), "chat:timeout.elsewhere")
		var done chat.Event
		start := time.Now()
		mod.rpc(ctx, t, "chat:timeout", map[string]any{"user_id": alice.id, "seconds": 2}, &done)
		if got := bob.nextEvent(ctx, t); got != done || got.Type != "timeout" || got.UserID != alice.id ||
			got.UntilMS < start.Add(2*time.Second).UnixMilli() || got.UntilMS > time.Now().Add(2*time.Second).UnixMilli() {
			t.Fatalf("time-out = %+v", got)
		}
		alice.refused(ctx, t, "chat:send", map[string]any{"text": "hi"}, 423, "you are timed out for another 2s")
		if got := alice.history(ctx, t).Room; got.TimeoutMS <= 0 || got.TimeoutMS > 2000 || got.Banned {
			t.Fatalf("room of the timed-out user = %+v, want up to 2s left", got)
		}
		if got := bob.history(ctx, t).Room; got.TimeoutMS != 0 {
			t.Fatalf("room of another user = %+v, want no time-out", got)
		}
		bob.send(ctx, t, "others still talk")
		elsewhere.send(ctx, t, "and alice talks elsewhere")
		time.Sleep(time.Until(time.UnixMilli(done.UntilMS)) + 100*time.Millisecond)
		alice.send(ctx, t, "back again")
	})

	t.Run("ban", func(t *testing.T) {
		alice, bob, mod := room(t, "chat:ban")
		bob.refused(ctx, t, "chat:ban", map[string]any{"user_id": alice.id}, 403, "only moderators")
		alice.send(ctx, t, "still here")

		mod.rpc(ctx, t, "chat:ban", map[string]any{"user_id": alice.id}, nil)
		if got := bob.nextEvent(ctx, t); got.Type != "ban" || got.UserID != alice.id {
			t.Fatalf("ban = %+v", got)
		}
		alice.refused(ctx, t, "chat:send", map[string]any{"text": "hi"}, 423, "you are banned from this channel")
		if got := alice.history(ctx, t).Room; !got.Banned || got.UserID != alice.id {
			t.Fatalf("room of the banned user = %+v", got)
		}
		// The ban is on the account, on any connection and after a restart.
		again := join(ctx, t, s.gateways[1], viewer("alice"), "chat:ban")
		s.restart()
		again.refused(ctx, t, "chat:send", map[string]any{"text": "hi"}, 423, "banned")
		// A time-out does not shorten a ban.
		mod.rpc(ctx, t, "chat:timeout", map[string]any{"user_id": alice.id, "seconds": 1}, nil)
		time.Sleep(1100 * time.Millisecond)
		alice.refused(ctx, t, "chat:send", map[string]any{"text": "hi"}, 423, "banned")
		bob.send(ctx, t, "others still talk")

		alice.refused(ctx, t, "chat:unban", map[string]any{"user_id": alice.id}, 403, "only moderators")
		mod.rpc(ctx, t, "chat:timeout", map[string]any{"user_id": alice.id, "seconds": 600}, nil)
		mod.rpc(ctx, t, "chat:unban", map[string]any{"user_id": alice.id}, nil)
		alice.send(ctx, t, "back again")
	})

	t.Run("slow mode", func(t *testing.T) {
		alice, bob, mod := room(t, "chat:slow")
		elsewhere := join(ctx, t, s.gateways[0], viewer("alice"), "chat:slow.elsewhere")
		bob.refused(ctx, t, "chat:slow", map[string]any{"seconds": 2}, 403, "only moderators")
		mod.rpc(ctx, t, "chat:slow", map[string]any{"seconds": 2}, nil)
		if got := bob.nextEvent(ctx, t); got.Type != "slow" || got.SlowSeconds == nil || *got.SlowSeconds != 2 {
			t.Fatalf("slow mode = %+v", got)
		}
		start := time.Now()
		alice.send(ctx, t, "one")
		alice.refused(ctx, t, "chat:send", map[string]any{"text": "two"}, 429, "slow mode: one message every 2s; try again in 2s")
		if got := alice.history(ctx, t).Room; got.SlowSeconds != 2 || got.SlowWaitMS <= 0 || got.SlowWaitMS > 2000 || got.Moderator {
			t.Fatalf("room after sending in slow mode = %+v", got)
		}
		if got := bob.history(ctx, t).Room; got.SlowSeconds != 2 || got.SlowWaitMS != 0 {
			t.Fatalf("room before sending in slow mode = %+v", got)
		}
		if got := mod.history(ctx, t).Room; !got.Moderator || got.SlowWaitMS != 0 {
			t.Fatalf("room of a moderator = %+v", got)
		}
		bob.send(ctx, t, "each user waits alone")
		mod.send(ctx, t, "moderators")
		mod.send(ctx, t, "do not wait")
		elsewhere.send(ctx, t, "other channels are not slow")
		elsewhere.send(ctx, t, "at all")
		time.Sleep(time.Until(start.Add(2100 * time.Millisecond)))
		alice.send(ctx, t, "two")

		mod.rpc(ctx, t, "chat:slow", map[string]any{"seconds": 0}, nil)
		if got := alice.history(ctx, t).Messages; len(got) != 5 {
			t.Fatalf("history = %+v, want the 5 accepted messages", got)
		}
		alice.send(ctx, t, "three")
		alice.send(ctx, t, "four")
	})
}

// TestUserRateLimit lets each account send 3 messages at once and then one a
// second, wherever it sends them.
func TestUserRateLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, chat.Config{UserInterval: time.Second, UserBurst: 3})
	alice := join(ctx, t, s.gateways[0], viewer("alice"), "chat:fast")
	second := join(ctx, t, s.gateways[1], viewer("alice"), "chat:fast.other")
	bob := join(ctx, t, s.gateways[1], viewer("bob"), "chat:fast")
	mod := join(ctx, t, s.gateways[1], moderator("mod"), "chat:fast")

	start := time.Now()
	for range 3 {
		alice.send(ctx, t, "quick")
	}
	alice.refused(ctx, t, "chat:send", map[string]any{"text": "too quick"}, 429, "you are sending too fast; try again in 1s")
	second.refused(ctx, t, "chat:send", map[string]any{"text": "too quick"}, 429, "too fast")
	bob.send(ctx, t, "my own limit")
	for range 3 {
		mod.send(ctx, t, "moderators are limited too")
	}
	mod.refused(ctx, t, "chat:send", map[string]any{"text": "too quick"}, 429, "too fast")
	if got := len(bob.history(ctx, t).Messages); got != 7 {
		t.Fatalf("history holds %d messages, want the 7 accepted", got)
	}
	time.Sleep(time.Until(start.Add(1100 * time.Millisecond)))
	alice.send(ctx, t, "and again")
}

// stored returns the data a JetStream stream holds on one of the log's subjects.
func stored(ctx context.Context, t *testing.T, s stack, subject string) []string {
	t.Helper()
	js, err := jetstream.New(s.nc)
	if err != nil {
		t.Fatal(err)
	}
	stream, err := js.Stream(ctx, "CHAT")
	if err != nil {
		t.Fatal(err)
	}
	info, err := stream.Info(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var data []string
	for seq := info.State.FirstSeq; seq <= info.State.LastSeq; seq++ {
		msg, err := stream.GetMsg(ctx, seq)
		if err != nil {
			continue // Deleted.
		}
		if msg.Subject == subject {
			data = append(data, string(msg.Data))
		}
	}
	return data
}

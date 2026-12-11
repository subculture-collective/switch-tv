package chat_test

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/subculture-collective/zaal/control/chat"
)

func (m *member) reply(ctx context.Context, t *testing.T, to, text string) chat.Message {
	t.Helper()
	var msg chat.Message
	m.rpc(ctx, t, "chat:send", map[string]any{"text": text, "reply_to": to}, &msg)
	return msg
}

// TestReplies quotes the message replied to, live, in history and in replay,
// and drops the quote's text once that message is deleted.
func TestReplies(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, unlimited)
	const channel = "chat:replies"
	alice := join(ctx, t, s.gateways[0], viewer("alice"), channel)
	bob := join(ctx, t, s.gateways[1], viewer("bob"), channel)
	mod := join(ctx, t, s.gateways[1], moderator("mod"), channel)
	elsewhere := join(ctx, t, s.gateways[0], viewer("carol"), "chat:replies.other")

	long := strings.Repeat("é", 100)
	first := alice.send(ctx, t, long)
	if first.Reply != nil {
		t.Fatalf("a plain message = %+v, want no reply", first)
	}
	// A busy channel pushes it out of the history; it can still be answered.
	for range chat.HistorySize {
		alice.send(ctx, t, "more")
	}
	answer := bob.reply(ctx, t, first.ID, "yes")
	want := chat.Reply{ID: first.ID, User: "alice", Text: strings.Repeat("é", 80) + "…"}
	if answer.Reply == nil || *answer.Reply != want {
		t.Fatalf("reply = %+v, want it to quote %+v", answer.Reply, want)
	}
	// A reply to a reply quotes only that one.
	back := alice.reply(ctx, t, answer.ID, "good")
	if want := (chat.Reply{ID: answer.ID, User: "bob", Text: "yes"}); back.Reply == nil || *back.Reply != want {
		t.Fatalf("reply to a reply = %+v, want %+v", back.Reply, want)
	}
	for {
		if got := mod.next(ctx, t).msg; got.ID == answer.ID {
			if !reflect.DeepEqual(got, answer) {
				t.Fatalf("live = %+v, want %+v", got, answer)
			}
			break
		}
	}
	latest := func() []chat.Message {
		got := mod.history(ctx, t).Messages
		return got[len(got)-2:]
	}
	if got := latest(); !reflect.DeepEqual(got, []chat.Message{answer, back}) {
		t.Fatalf("history = %+v, want %+v and %+v", got, answer, back)
	}
	replayed := func() []chat.Message {
		got, _ := mod.replayAll(ctx, t, answer.ReceivedAtMS, back.ReceivedAtMS)
		return got[slices.IndexFunc(got, func(m chat.Message) bool { return m.ID == answer.ID }):]
	}
	if got := replayed(); !reflect.DeepEqual(got, []chat.Message{answer, back}) {
		t.Fatalf("replay = %+v, want %+v and %+v", got, answer, back)
	}

	// Unknown, other-channel and wildcard ids are refused.
	other := elsewhere.send(ctx, t, "over here")
	for _, id := range []string{"AAAAAAAAAAAAAAAAAAAAAAAAAA", other.ID, "*", ">"} {
		bob.refused(ctx, t, "chat:send", map[string]any{"text": "what", "reply_to": id}, 404, "the message you are replying to is gone")
	}

	// A deleted message cannot be answered, and its quotes lose their text.
	mod.rpc(ctx, t, "chat:delete", map[string]any{"id": answer.ID}, nil)
	bob.refused(ctx, t, "chat:send", map[string]any{"text": "again", "reply_to": answer.ID}, 404, "is gone")
	unquoted := back
	unquoted.Reply = &chat.Reply{ID: answer.ID, User: "bob"}
	history := mod.history(ctx, t).Messages
	if got := history[len(history)-1]; !reflect.DeepEqual(got, unquoted) {
		t.Fatalf("history after the deletion = %+v, want %+v", got, unquoted)
	}
	got, _ := mod.replayAll(ctx, t, first.ReceivedAtMS, back.ReceivedAtMS)
	if last := got[len(got)-1]; !reflect.DeepEqual(last, unquoted) {
		t.Fatalf("replay after the deletion = %+v, want %+v", last, unquoted)
	}

	// A held reply keeps its quote, unless the message goes while it waits.
	mod.rpc(ctx, t, "chat:links", map[string]any{"hold": true}, nil)
	target := alice.send(ctx, t, "a target")
	held := bob.reply(ctx, t, target.ID, "see example.com")
	if !held.Pending || held.Reply == nil || held.Reply.Text != "a target" {
		t.Fatalf("held reply = %+v", held)
	}
	// Nor can a held message be answered: nobody else has it.
	alice.refused(ctx, t, "chat:send", map[string]any{"text": "hm", "reply_to": held.ID}, 404, "is gone")
	mod.rpc(ctx, t, "chat:delete", map[string]any{"id": target.ID}, nil)
	mod.rpc(ctx, t, "chat:approve", map[string]any{"id": held.ID}, nil)
	history = mod.history(ctx, t).Messages
	at := slices.IndexFunc(history, func(m chat.Message) bool { return m.ID == held.ID })
	if at < 0 || history[at].Reply == nil || history[at].Reply.Text != "" {
		t.Fatalf("approved reply to a deleted message: history = %+v", history)
	}
}

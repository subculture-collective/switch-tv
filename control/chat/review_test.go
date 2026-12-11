package chat_test

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/subculture-collective/zaal/control/chat"
)

// TestHoldForReview covers the link rule, the review queue, and approving and
// rejecting held messages.
func TestHoldForReview(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, unlimited)
	const channel = "chat:review"
	alice := join(ctx, t, s.gateways[0], viewer("alice"), channel)
	bob := join(ctx, t, s.gateways[1], viewer("bob"), channel)
	mod := join(ctx, t, s.gateways[1], moderator("mod"), channel)
	boss := join(ctx, t, s.gateways[0], admin("boss"), channel)

	// Off by default: links flow.
	first := alice.send(ctx, t, "see https://example.com/a")
	for _, m := range []*member{alice, bob, mod} {
		if got := m.next(ctx, t).msg; first.Pending || !reflect.DeepEqual(got, first) {
			t.Fatalf("with no link rule, %s got %+v, want %+v", m.name, got, first)
		}
	}

	bob.refused(ctx, t, "chat:links", map[string]any{"hold": true}, 403, "only moderators")
	var queue chat.Review
	bob.refused(ctx, t, "chat:pending", nil, 403, "only moderators")
	mod.rpc(ctx, t, "chat:pending", nil, &queue)
	if queue.HoldLinks || len(queue.Messages) != 0 {
		t.Fatalf("queue of a new channel = %+v", queue)
	}
	mod.refused(ctx, t, "chat:links", nil, 400, "hold must be true or false")
	var rule chat.Event
	mod.rpc(ctx, t, "chat:links", map[string]any{"hold": true}, &rule)
	if got := bob.nextEvent(ctx, t); got.AtMS != rule.AtMS || got.Type != "links" || got.HoldLinks == nil || !*got.HoldLinks {
		t.Fatalf("link rule = %+v, published %+v", rule, got)
	}
	if got := bob.history(ctx, t).Room; !got.HoldLinks {
		t.Fatalf("room with the link rule on = %+v", got)
	}
	alice.nextEvent(ctx, t)
	mod.nextEvent(ctx, t)

	// A held message comes back to its sender as pending, and nobody else gets it.
	held := alice.send(ctx, t, "free stuff at ＷＷＷ.example.com")
	if !held.Pending || held.ID == "" {
		t.Fatalf("message with a link = %+v, want pending", held)
	}
	time.Sleep(10 * time.Millisecond) // So the next message has a later time.
	plain := alice.send(ctx, t, "no link here, e.g. this")
	for _, m := range []*member{alice, bob, mod} {
		if got := m.next(ctx, t).msg; !reflect.DeepEqual(got, plain) {
			t.Fatalf("%s got %+v, want only %+v", m.name, got, plain)
		}
	}
	// Moderators are not held.
	modLink := mod.send(ctx, t, "rules at example.org")
	if modLink.Pending || !reflect.DeepEqual(bob.next(ctx, t).msg, modLink) {
		t.Fatalf("moderator's link %+v was held", modLink)
	}
	if want := []string{"moderator"}; !slices.Equal(modLink.Badges, want) {
		t.Fatalf("moderator's badges = %v, want %v", modLink.Badges, want)
	}
	alice.next(ctx, t)
	mod.next(ctx, t)

	history := alice.history(ctx, t)
	if want := []chat.Message{held}; !reflect.DeepEqual(history.Pending, want) {
		t.Fatalf("alice's pending = %+v, want %+v", history.Pending, want)
	}
	if slices.ContainsFunc(history.Messages, func(m chat.Message) bool { return m.ID == held.ID }) {
		t.Fatalf("history lists the held message: %+v", history.Messages)
	}
	if got := bob.history(ctx, t).Pending; len(got) != 0 {
		t.Fatalf("bob's pending = %+v, want none", got)
	}
	mod.rpc(ctx, t, "chat:pending", nil, &queue)
	if len(queue.Messages) != 1 || !reflect.DeepEqual(queue.Messages[0].Message, held) || queue.Messages[0].Reason != "link" || !queue.HoldLinks {
		t.Fatalf("queue = %+v, want %+v held for its link", queue, held)
	}
	// Another channel's queue is its own.
	mod.rpc(ctx, t, "chat:pending", map[string]any{"channel": "chat:review.other"}, &queue)
	if len(queue.Messages) != 0 || queue.HoldLinks {
		t.Fatalf("another channel's queue = %+v", queue)
	}

	// Approved, it goes out with the time the service first received it.
	time.Sleep(50 * time.Millisecond)
	bob.refused(ctx, t, "chat:approve", map[string]any{"id": held.ID}, 403, "only moderators")
	var done chat.Event
	mod.rpc(ctx, t, "chat:approve", map[string]any{"id": held.ID}, &done)
	if done.Type != "approve" || done.ID != held.ID || done.UserID != alice.id {
		t.Fatalf("approval = %+v", done)
	}
	approved := held
	approved.Pending = false
	for _, m := range []*member{alice, bob, mod} {
		got := m.next(ctx, t).msg
		if !reflect.DeepEqual(got, approved) {
			t.Fatalf("%s got %+v, want %+v", m.name, got, approved)
		}
		if got.ReceivedAtMS >= plain.ReceivedAtMS {
			t.Fatalf("approved message has time %d, want its original, before %d", got.ReceivedAtMS, plain.ReceivedAtMS)
		}
		if event := m.nextEvent(ctx, t); event != done {
			t.Fatalf("%s got %+v, want the approval", m.name, event)
		}
	}
	history = bob.history(ctx, t)
	if !slices.ContainsFunc(history.Messages, func(m chat.Message) bool { return reflect.DeepEqual(m, approved) }) {
		t.Fatalf("history = %+v, want it to hold %+v", history.Messages, approved)
	}
	if got := alice.history(ctx, t).Pending; len(got) != 0 {
		t.Fatalf("alice's pending after approval = %+v", got)
	}
	mod.refused(ctx, t, "chat:approve", map[string]any{"id": held.ID}, 404, "no such message")
	boss.refused(ctx, t, "chat:reject", map[string]any{"id": held.ID}, 404, "no such message")

	// Rejected, it never goes out, and history lists it as deleted.
	unwanted := alice.send(ctx, t, "click bit.ly/xyz now")
	if !unwanted.Pending {
		t.Fatalf("%+v was not held", unwanted)
	}
	done = chat.Event{}
	boss.rpc(ctx, t, "chat:reject", map[string]any{"id": unwanted.ID}, &done)
	for _, m := range []*member{alice, bob} {
		if event := m.nextEvent(ctx, t); event != done || event.Type != "reject" || event.ID != unwanted.ID || event.UserID != alice.id {
			t.Fatalf("%s got %+v, want the rejection of %s", m.name, event, unwanted.ID)
		}
	}
	after := bob.send(ctx, t, "after")
	for _, m := range []*member{alice, bob} {
		if got := m.next(ctx, t).msg; !reflect.DeepEqual(got, after) {
			t.Fatalf("%s got %+v, want only %+v", m.name, got, after)
		}
	}
	history = alice.history(ctx, t)
	if len(history.Pending) != 0 || !slices.Contains(history.Deleted, unwanted.ID) ||
		slices.ContainsFunc(history.Messages, func(m chat.Message) bool { return m.ID == unwanted.ID }) {
		t.Fatalf("history after the rejection = %+v", history)
	}
	mod.refused(ctx, t, "chat:approve", map[string]any{"id": unwanted.ID}, 404, "no such message")
	mod.refused(ctx, t, "chat:approve", map[string]any{"id": "not an id"}, 400, "invalid message id")

	// Both decisions are in the audit log, against alice.
	var user chat.UserHistory
	mod.rpc(ctx, t, "chat:user", map[string]any{"user_id": alice.id}, &user)
	var got []string
	for _, action := range user.Actions {
		got = append(got, action.Type+" "+action.ID+" by "+action.Moderator)
	}
	if want := []string{"reject " + unwanted.ID + " by boss", "approve " + held.ID + " by mod"}; !slices.Equal(got, want) {
		t.Fatalf("actions against alice = %q, want %q", got, want)
	}
	var page chat.AuditLog
	boss.rpc(ctx, t, "chat:audit", nil, &page)
	if len(page.Actions) < 3 || page.Actions[2].Type != "links" || page.Actions[2].HoldLinks == nil {
		t.Fatalf("audit log = %+v, want the link rule third from the top", page.Actions)
	}

	// Turned off, links flow again; held ones survive a restart and still wait.
	waiting := alice.send(ctx, t, "one more at example.net")
	s.restart()
	mod.rpc(ctx, t, "chat:links", map[string]any{"hold": false}, nil)
	free := alice.send(ctx, t, "now example.net goes out")
	if free.Pending || !reflect.DeepEqual(bob.next(ctx, t).msg, free) {
		t.Fatalf("with the rule off, %+v did not reach bob", free)
	}
	mod.rpc(ctx, t, "chat:pending", nil, &queue)
	if len(queue.Messages) != 1 || queue.Messages[0].ID != waiting.ID || queue.HoldLinks {
		t.Fatalf("queue after a restart = %+v, want %s waiting", queue, waiting.ID)
	}
}

// TestDeleteHeld deletes a message that still waits for review.
func TestDeleteHeld(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	s := startStack(ctx, t, unlimited)
	const channel = "chat:deleteheld"
	alice := join(ctx, t, s.gateways[0], viewer("alice"), channel)
	mod := join(ctx, t, s.gateways[1], moderator("mod"), channel)
	mod.rpc(ctx, t, "chat:links", map[string]any{"hold": true}, nil)
	alice.nextEvent(ctx, t)
	mod.nextEvent(ctx, t)
	held := alice.send(ctx, t, "see example dot com")
	kept := alice.send(ctx, t, "and example . net")
	if !held.Pending || !kept.Pending {
		t.Fatalf("%+v and %+v, want both held", held, kept)
	}

	// A deletion in another channel leaves it waiting.
	mod.rpc(ctx, t, "chat:delete", map[string]any{"channel": channel + ".other", "id": held.ID}, nil)
	var queue chat.Review
	mod.rpc(ctx, t, "chat:pending", nil, &queue)
	if len(queue.Messages) != 2 {
		t.Fatalf("queue = %+v, want both messages", queue)
	}

	var done chat.Event
	mod.rpc(ctx, t, "chat:delete", map[string]any{"id": held.ID}, &done)
	if done.ID != held.ID || done.UserID != alice.id {
		t.Fatalf("deletion = %+v, want alice's %s", done, held.ID)
	}
	for _, m := range []*member{alice, mod} {
		if event := m.nextEvent(ctx, t); event != done {
			t.Fatalf("%s got %+v, want %+v", m.name, event, done)
		}
	}
	mod.rpc(ctx, t, "chat:pending", nil, &queue)
	if len(queue.Messages) != 1 || queue.Messages[0].ID != kept.ID {
		t.Fatalf("queue = %+v, want only %s", queue, kept.ID)
	}
	history := alice.history(ctx, t)
	if !reflect.DeepEqual(history.Pending, []chat.Message{kept}) || !slices.Contains(history.Deleted, held.ID) {
		t.Fatalf("history = %+v, want %s pending and %s deleted", history, kept.ID, held.ID)
	}
	mod.refused(ctx, t, "chat:approve", map[string]any{"id": held.ID}, 404, "no such message")
}

// classifier scores by the message's text.
type classifier func(ctx context.Context, msg chat.Message) (float64, error)

func (c classifier) Score(ctx context.Context, msg chat.Message) (float64, error) { return c(ctx, msg) }

// TestClassifier holds messages scored above the threshold, and sends the
// others, also when the classifier fails or does not answer in time.
func TestClassifier(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	stuck := make(chan struct{})
	defer close(stuck)
	config := unlimited
	config.HoldScore = 0.5
	config.ClassifyTimeout = 100 * time.Millisecond
	config.Classifier = classifier(func(ctx context.Context, msg chat.Message) (float64, error) {
		switch {
		case strings.Contains(msg.Text, "suspect"):
			return 0.9, nil
		case strings.Contains(msg.Text, "borderline"):
			return 0.5, nil
		case strings.Contains(msg.Text, "error"):
			return 0, errors.New("model unavailable")
		case strings.Contains(msg.Text, "stuck"):
			<-stuck // Ignores ctx, as a broken classifier might.
		}
		return 0.1, nil
	})
	s := startStack(ctx, t, config)
	alice := join(ctx, t, s.gateways[0], viewer("alice"), "chat:classified")
	bob := join(ctx, t, s.gateways[1], viewer("bob"), "chat:classified")
	mod := join(ctx, t, s.gateways[1], moderator("mod"), "chat:classified")

	suspect := alice.send(ctx, t, "a suspect message")
	if !suspect.Pending {
		t.Fatalf("%+v was not held", suspect)
	}
	var queue chat.Review
	mod.rpc(ctx, t, "chat:pending", nil, &queue)
	if len(queue.Messages) != 1 || queue.Messages[0].Reason != "classifier" || queue.Messages[0].Score != 0.9 {
		t.Fatalf("queue = %+v, want %s held at 0.9", queue, suspect.ID)
	}
	if modSuspect := mod.send(ctx, t, "a suspect moderator"); modSuspect.Pending {
		t.Fatalf("moderator's message %+v was held", modSuspect)
	}
	if got := bob.next(ctx, t).msg; got.Text != "a suspect moderator" {
		t.Fatalf("bob got %+v, want the moderator's message", got)
	}

	for _, text := range []string{"borderline", "an error", "stuck"} {
		start := time.Now()
		sent := alice.send(ctx, t, text)
		got := bob.next(ctx, t)
		if sent.Pending || !reflect.DeepEqual(got.msg, sent) {
			t.Fatalf("%q: sent %+v, bob got %+v", text, sent, got.msg)
		}
		if took := got.at.Sub(start); took > config.ClassifyTimeout+maxDelivery {
			t.Errorf("%q took %v to reach bob, want at most %v", text, took, config.ClassifyTimeout+maxDelivery)
		}
	}
}

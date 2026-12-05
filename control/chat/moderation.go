package chat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"regexp"
	"strconv"
	"sync"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

const (
	// MaxTimeout and MaxSlowMode bound the durations moderators can set.
	MaxTimeout  = 14 * 24 * time.Hour
	MaxSlowMode = 10 * time.Minute
)

// Event is a moderator action. It is published on the channel it applies to at
// once, and its Type tells it apart from a batch of messages.
type Event struct {
	// Type is "delete", "timeout", "ban", "unban" or "slow".
	Type    string `json:"type"`
	Channel string `json:"channel"`
	// ID is the deleted message.
	ID string `json:"id,omitempty"`
	// UserID is who was timed out, banned or unbanned.
	UserID string `json:"user_id,omitempty"`
	// UntilMS is when a time-out ends, in Unix milliseconds.
	UntilMS int64 `json:"until_ms,omitempty"`
	// SlowSeconds is the channel's new slow mode interval; 0 turns it off.
	SlowSeconds *int `json:"slow_seconds,omitempty"`
	// AtMS is when the chat service received the action, in Unix milliseconds.
	AtMS int64 `json:"at_ms"`
}

var (
	// Message IDs come from crypto/rand.Text.
	messageIDPattern = regexp.MustCompile(`^[A-Z2-7]{26}$`)
	// Account IDs are UUIDs; this keeps them usable in a bucket key.
	userIDPattern = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
)

// moderation is the arguments of a moderator's call.
type moderation struct {
	Channel string `json:"channel"`
	ID      string `json:"id"`
	UserID  string `json:"user_id"`
	Seconds int    `json:"seconds"`
}

// moderate carries out a moderator action and publishes it on the channel.
func (s *Service) moderate(ctx context.Context, action string, by caller, args moderation, at time.Time) (Event, error) {
	stream, err := streamFor(args.Channel)
	if err != nil {
		return Event{}, err
	}
	if !by.moderator() {
		return Event{}, &refusal{codeForbidden, "only moderators can do that"}
	}
	event := Event{Type: action, Channel: args.Channel, AtMS: at.UnixMilli()}

	if action == "delete" || action == "slow" {
		if action == "delete" {
			err = s.delete(ctx, stream, args.ID, &event)
		} else {
			err = s.setSlowMode(ctx, stream, args.Seconds, &event)
		}
	} else {
		err = s.restrict(ctx, stream, by, args, at, &event)
	}
	if err != nil {
		return Event{}, err
	}
	log.Printf("chat: moderator %s: %s in %s (message %q, user %q, %d s)",
		by.id, action, args.Channel, event.ID, event.UserID, args.Seconds)
	return event, nil
}

// delete records the deletion, tells every client and erases the message from
// the log. A message too old for the log is still removed from screens.
func (s *Service) delete(ctx context.Context, stream, id string, event *Event) error {
	if !messageIDPattern.MatchString(id) {
		return &refusal{codeBadRequest, "invalid message id"}
	}
	event.ID = id
	data, err := json.Marshal(event)
	if err != nil {
		return err
	}
	// From here on history leaves the message out, even if erasing it fails.
	if _, err := s.js.Publish(ctx, deletedSubject+stream, data); err != nil {
		return fmt.Errorf("record deletion: %w", err)
	}
	// Out of the next batch first, so no batch holds it after the event.
	s.batches.remove(stream, id)
	if err := s.publish(stream, event); err != nil {
		return err
	}
	logged, err := read(ctx, s.history, logSubject+stream)
	if err != nil {
		return err
	}
	for _, raw := range logged {
		var msg Message
		if err := json.Unmarshal(raw.Data(), &msg); err != nil {
			return fmt.Errorf("decode log: %w", err)
		}
		if msg.ID != id {
			continue
		}
		meta, err := raw.Metadata()
		if err != nil {
			return err
		}
		seq := meta.Sequence.Stream
		if err := s.history.SecureDeleteMsg(ctx, seq); err != nil {
			// Newer messages, or another moderator, may have removed it already.
			if _, got := s.history.GetMsg(ctx, seq); !errors.Is(got, jetstream.ErrMsgNotFound) {
				return fmt.Errorf("erase message: %w", err)
			}
		}
	}
	return nil
}

// restrict times out, bans or unbans a user in a channel.
func (s *Service) restrict(ctx context.Context, stream string, by caller, args moderation, at time.Time, event *Event) error {
	if !userIDPattern.MatchString(args.UserID) {
		return &refusal{codeBadRequest, "invalid user id"}
	}
	if args.UserID == by.id {
		return &refusal{codeBadRequest, "you cannot do that to yourself"}
	}
	event.UserID = args.UserID
	ban, timeout := banKey(stream, args.UserID), timeoutKey(stream, args.UserID)
	var err error
	switch event.Type {
	case "ban":
		_, err = s.state.Put(ctx, ban, nil)
	case "timeout":
		duration := time.Duration(args.Seconds) * time.Second
		if args.Seconds < 1 || args.Seconds > int(MaxTimeout/time.Second) {
			return &refusal{codeBadRequest, fmt.Sprintf("seconds must be 1 to %d", int(MaxTimeout/time.Second))}
		}
		event.UntilMS = at.Add(duration).UnixMilli()
		_, err = s.state.Put(ctx, timeout, strconv.AppendInt(nil, event.UntilMS, 10))
	case "unban": // Lifts a time-out too.
		err = errors.Join(s.state.Delete(ctx, ban), s.state.Delete(ctx, timeout))
	}
	if err != nil {
		return fmt.Errorf("%s: %w", event.Type, err)
	}
	return s.publish(stream, event)
}

// setSlowMode makes everyone but moderators wait between messages in a channel.
func (s *Service) setSlowMode(ctx context.Context, stream string, seconds int, event *Event) error {
	if seconds < 0 || seconds > int(MaxSlowMode/time.Second) {
		return &refusal{codeBadRequest, fmt.Sprintf("seconds must be 0 to %d", int(MaxSlowMode/time.Second))}
	}
	event.SlowSeconds = &seconds
	if _, err := s.state.Put(ctx, slowKey(stream), strconv.AppendInt(nil, int64(seconds), 10)); err != nil {
		return fmt.Errorf("set slow mode: %w", err)
	}
	return s.publish(stream, event)
}

// publish sends a moderator action to the channel's clients.
func (s *Service) publish(stream string, event *Event) error {
	data, err := json.Marshal(event)
	if err != nil {
		return err
	}
	if err := s.nc.Publish(liveSubject+stream, data); err != nil {
		return fmt.Errorf("publish %s: %w", event.Type, err)
	}
	return nil
}

// checkRestrictions refuses a user who is banned from the channel or timed out.
func (s *Service) checkRestrictions(ctx context.Context, stream, userID string, now time.Time) error {
	if _, found, err := s.get(ctx, banKey(stream, userID)); err != nil || found {
		if found {
			return &refusal{codeRestricted, "you are banned from this channel"}
		}
		return err
	}
	until, _, err := s.get(ctx, timeoutKey(stream, userID))
	if err != nil {
		return err
	}
	if wait := time.UnixMilli(until).Sub(now); wait > 0 {
		return &refusal{codeRestricted, "you are timed out for another " + roundUp(wait)}
	}
	return nil
}

// checkSlowMode refuses a message sent too soon after the user's last one, and
// otherwise counts this one.
func (s *Service) checkSlowMode(ctx context.Context, stream, userID string, now time.Time) error {
	seconds, _, err := s.get(ctx, slowKey(stream))
	if err != nil || seconds <= 0 {
		return err
	}
	every := time.Duration(seconds) * time.Second
	if wait := s.slow.take(stream+" "+userID, every, now); wait > 0 {
		return &refusal{codeTooFast, fmt.Sprintf("slow mode: one message every %s; try again in %s", every, roundUp(wait))}
	}
	return nil
}

// get reads a number from the state bucket; an empty value reads as 0.
func (s *Service) get(ctx context.Context, key string) (int64, bool, error) {
	entry, err := s.state.Get(ctx, key)
	if errors.Is(err, jetstream.ErrKeyNotFound) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("read %s: %w", key, err)
	}
	if len(entry.Value()) == 0 {
		return 0, true, nil
	}
	n, err := strconv.ParseInt(string(entry.Value()), 10, 64)
	if err != nil {
		return 0, false, fmt.Errorf("read %s: %w", key, err)
	}
	return n, true, nil
}

// Keys put the user before the stream, whose name may contain dots.
func banKey(stream, userID string) string     { return "ban." + userID + "." + stream }
func timeoutKey(stream, userID string) string { return "timeout." + userID + "." + stream }
func slowKey(stream string) string            { return "slow." + stream }

// pacer remembers when each user last sent in a channel in slow mode. It is
// kept in memory, so each chat service instance counts on its own.
type pacer struct {
	mu     sync.Mutex
	last   map[string]time.Time
	pruned time.Time
}

// take counts a message at now and returns 0, or, if the key's last one was
// less than every ago, returns the time left.
func (p *pacer) take(key string, every time.Duration, now time.Time) time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.last == nil {
		p.last = map[string]time.Time{}
	}
	if now.Sub(p.pruned) > MaxSlowMode {
		for k, at := range p.last {
			if now.Sub(at) > MaxSlowMode {
				delete(p.last, k)
			}
		}
		p.pruned = now
	}
	if at, ok := p.last[key]; ok {
		if wait := every - now.Sub(at); wait > 0 {
			return wait
		}
	}
	p.last[key] = now
	return 0
}

package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/nats-io/nats.go/jetstream"
	"golang.org/x/text/unicode/norm"
)

const (
	// DefaultHoldScore and DefaultClassifyTimeout apply when Config leaves them zero.
	DefaultHoldScore       = 0.8
	DefaultClassifyTimeout = 200 * time.Millisecond

	// heldAge is how long a message waits for review before it is dropped.
	heldAge   = 24 * time.Hour
	heldBytes = 64 << 20

	// Reasons a message is held.
	reasonLink       = "link"
	reasonClassifier = "classifier"
)

// Classifier scores a message before it is sent. A score above
// Config.HoldScore holds the message for review. Score must return when ctx
// ends; the service stops waiting then anyway and sends the message.
type Classifier interface {
	Score(ctx context.Context, msg Message) (float64, error)
}

// Held is a message waiting for a moderator.
type Held struct {
	Message
	// Reason is "link" or "classifier".
	Reason string `json:"reason"`
	// Score is the classifier's, if it held the message.
	Score float64 `json:"score,omitempty"`
}

// Review is a channel's queue of held messages, as moderators see it.
type Review struct {
	// Messages are oldest first.
	Messages []Held `json:"messages"`
	// HoldLinks is whether the channel holds messages with links.
	HoldLinks bool `json:"hold_links"`
}

const (
	// linkDomains are the top-level domains that make dotted words a host
	// name, so that node.js and e.g. are not one.
	linkDomains = `com|net|org|info|biz|xyz|io|co|ai|app|dev|gg|tv|me|to|ly|be|` +
		`uk|us|ca|au|de|fr|nl|eu|ru|cn|jp|br|online|site|shop|store|link|live|top|click`
	// spacedDomains are the ones that count after a spaced-out dot. The list is
	// shorter, as words such as "to" and "me" often follow a "dot" or a lone ".".
	spacedDomains = `com|net|org|xyz|io|co|gg|tv|ly`
)

// linkPattern finds, in text that hasLink has prepared, a URL, a www. address,
// a host name such as example.com, or one spaced out as "example . com" or
// "example dot com".
var linkPattern = regexp.MustCompile(`\b[a-z][a-z0-9+.-]*://\S|\bwww\.\S` +
	`|\b(?:[a-z0-9-]+\.)+(?:` + linkDomains + `)\b` +
	`|\b[a-z0-9-]+\s+(?:\.|dot)\s+(?:` + spacedDomains + `)\b`)

// hasLink reports whether text contains a link. Full-width and other
// compatibility letters count as the plain ones, and invisible characters are
// ignored.
func hasLink(text string) bool {
	text = strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		return unicode.ToLower(r)
	}, norm.NFKC.String(text))
	return linkPattern.MatchString(text)
}

// screen decides whether a message must wait for review, and why. A
// classifier that fails or is too slow lets the message through.
func (s *Service) screen(ctx context.Context, stream string, msg Message) (Held, bool, error) {
	if hasLink(msg.Text) {
		_, hold, err := s.get(ctx, linksKey(stream))
		if err != nil || hold {
			return Held{Message: msg, Reason: reasonLink}, hold, err
		}
	}
	if s.classifier == nil {
		return Held{}, false, nil
	}
	score, err := s.classify(ctx, msg)
	if err != nil {
		countClassified("failed")
		log.Printf("chat: classifier: %v; sending message %s", err, msg.ID)
		return Held{}, false, nil
	}
	if score > s.holdScore {
		countClassified("held")
		return Held{Message: msg, Reason: reasonClassifier, Score: score}, true, nil
	}
	countClassified("passed")
	return Held{}, false, nil
}

// classify runs the classifier for at most the configured time.
func (s *Service) classify(ctx context.Context, msg Message) (float64, error) {
	ctx, cancel := context.WithTimeout(ctx, s.classifyTimeout)
	defer cancel()
	type result struct {
		score float64
		err   error
	}
	done := make(chan result, 1)
	go func() {
		score, err := s.classifier.Score(ctx, msg)
		done <- result{score, err}
	}()
	select {
	case r := <-done:
		return r.score, r.err
	case <-ctx.Done():
		return 0, fmt.Errorf("no score within %s", s.classifyTimeout)
	}
}

// hold puts a message in the channel's review queue.
func (s *Service) hold(ctx context.Context, stream string, held Held) error {
	held.Pending = true
	data, err := json.Marshal(held)
	if err != nil {
		return err
	}
	if _, err := s.pending.Create(ctx, heldKey(held.UserID, stream, held.ID), data); err != nil {
		return fmt.Errorf("hold message in %s: %w", held.Channel, err)
	}
	log.Printf("chat: held message %s from %s in %s: %s", held.ID, held.UserID, held.Channel, held.Reason)
	return nil
}

type heldEntry struct {
	Held
	key      string
	revision uint64
}

// held returns the messages waiting under a key filter, oldest first.
func (s *Service) held(ctx context.Context, filter string) ([]heldEntry, error) {
	watcher, err := s.pending.WatchFiltered(ctx, []string{filter}, jetstream.IgnoreDeletes())
	if err != nil {
		return nil, fmt.Errorf("read held messages: %w", err)
	}
	defer func() { _ = watcher.Stop() }()
	var entries []heldEntry
	for {
		select {
		case entry := <-watcher.Updates():
			if entry == nil { // All current values are in.
				slices.SortFunc(entries, func(a, b heldEntry) int { return cmp.Compare(a.ReceivedAtMS, b.ReceivedAtMS) })
				return entries, nil
			}
			e := heldEntry{key: entry.Key(), revision: entry.Revision()}
			if err := json.Unmarshal(entry.Value(), &e.Held); err != nil {
				return nil, fmt.Errorf("decode held message %s: %w", entry.Key(), err)
			}
			entries = append(entries, e)
		case <-ctx.Done():
			return nil, fmt.Errorf("read held messages: %w", ctx.Err())
		}
	}
}

// unhold takes a message out of the channel's review queue, and returns it, or
// nil if it was not waiting there.
func (s *Service) unhold(ctx context.Context, stream, id string) (*Message, error) {
	entries, err := s.held(ctx, heldKey("*", stream, id))
	if err != nil || len(entries) == 0 {
		return nil, err
	}
	if err := s.pending.Purge(ctx, entries[0].key); err != nil {
		return nil, fmt.Errorf("delete held message %s: %w", id, err)
	}
	return &entries[0].Message, nil
}

// pendingFor returns the caller's own held messages in a channel.
func (s *Service) pendingFor(ctx context.Context, stream, userID string) ([]Message, error) {
	pending := []Message{}
	if !userIDPattern.MatchString(userID) {
		return pending, nil
	}
	entries, err := s.held(ctx, heldKey(userID, stream, "*"))
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		e.complete()
		pending = append(pending, e.Message)
	}
	return pending, nil
}

// review returns a channel's queue for moderators.
func (s *Service) review(ctx context.Context, channel string, by caller) (Review, error) {
	stream, err := streamFor(channel)
	if err != nil {
		return Review{}, err
	}
	if !by.moderator() {
		return Review{}, &refusal{codeForbidden, "only moderators can do that"}
	}
	entries, err := s.held(ctx, heldKey("*", stream, "*"))
	if err != nil {
		return Review{}, err
	}
	queue := Review{Messages: []Held{}}
	for _, e := range entries {
		queue.Messages = append(queue.Messages, e.Held)
	}
	_, queue.HoldLinks, err = s.get(ctx, linksKey(stream))
	return queue, err
}

// decide approves or rejects a held message. An approved one goes out with
// the time the service first received it; a rejected one is recorded as
// deleted, so the sender's screen drops it too.
func (s *Service) decide(ctx context.Context, stream string, args moderation, done *Action) error {
	if !messageIDPattern.MatchString(args.ID) {
		return &refusal{codeBadRequest, "invalid message id"}
	}
	done.ID = args.ID
	entries, err := s.held(ctx, heldKey("*", stream, args.ID))
	if err != nil {
		return err
	}
	if len(entries) == 0 {
		return &refusal{codeNotFound, "no such message is waiting for review"}
	}
	e := entries[0]
	// Only one moderator's decision takes the message out of the queue.
	err = s.pending.Purge(ctx, e.key, jetstream.LastRevision(e.revision))
	if errors.Is(err, jetstream.ErrKeyRevisionMismatch) {
		return &refusal{codeNotFound, "no such message is waiting for review"}
	}
	if err != nil {
		return fmt.Errorf("%s: %w", done.Type, err)
	}
	done.UserID, done.User = e.UserID, e.User
	msg := e.Message
	msg.Pending = false
	msg.complete()
	if done.Type == "approve" {
		// The message it answers may have been deleted while it waited.
		if err := s.unquoteDeleted(ctx, stream, []Message{msg}); err != nil {
			return err
		}
		if err := s.fanOut(ctx, stream, msg); err != nil {
			return err
		}
	} else {
		data, err := json.Marshal(done.Event)
		if err != nil {
			return err
		}
		if _, err := s.js.Publish(ctx, deletedSubject+stream, data); err != nil {
			return fmt.Errorf("record rejection: %w", err)
		}
	}
	return s.publish(stream, &done.Event)
}

// setLinkRule holds, or stops holding, messages with links in a channel.
func (s *Service) setLinkRule(ctx context.Context, stream string, hold *bool, event *Event) error {
	if hold == nil {
		return &refusal{codeBadRequest, "hold must be true or false"}
	}
	event.HoldLinks = hold
	var err error
	if *hold {
		_, err = s.state.Put(ctx, linksKey(stream), nil)
	} else {
		err = s.state.Delete(ctx, linksKey(stream))
	}
	if err != nil {
		return fmt.Errorf("set link rule: %w", err)
	}
	return s.publish(stream, event)
}

// heldKey puts the user first, as the stream's name may contain dots.
func heldKey(userID, stream, id string) string { return userID + "." + stream + "." + id }
func linksKey(stream string) string            { return "links." + stream }

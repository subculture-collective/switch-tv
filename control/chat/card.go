package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

const (
	// CardSize is how many of a user's messages a card lists.
	CardSize = 20
	// cardScan is how many of the replay log's latest messages, of all
	// channels, a card looks through, so one call costs about the same on any
	// channel.
	cardScan = 2000
	// maxCardName bounds a name a card is asked for, in bytes.
	maxCardName = 100
)

// Card is what a client shows when someone opens a user from a name in chat.
type Card struct {
	// UserID is the account, or empty if no recent message names it.
	UserID string `json:"user_id"`
	// Messages are the user's latest in the channel, newest first, from the
	// last cardScan messages the service logged. Deleted and held messages are
	// not in the replay log.
	Messages []Message `json:"messages"`
}

// card returns the latest messages of a user, named by account ID or, for a
// mention, by name in any letter case, in a channel. key says whose call it is,
// for the rate limit.
func (s *Service) card(ctx context.Context, channel, key, userID, name string, at time.Time) (Card, error) {
	stream, err := streamFor(channel)
	if err != nil {
		return Card{}, err
	}
	if (userID == "") == (name == "") || (userID != "" && !userIDPattern.MatchString(userID)) || len(name) > maxCardName {
		return Card{}, &refusal{codeBadRequest, "need one user_id or name"}
	}
	if ok, wait := s.lookups.Allow(key, at); !ok {
		return Card{}, &refusal{codeTooFast, "you are opening cards too fast; try again in " + roundUp(wait)}
	}
	info, err := s.replays.Info(ctx)
	if err != nil {
		return Card{}, fmt.Errorf("read replay log: %w", err)
	}
	start := max(info.State.FirstSeq, 1)
	if last := info.State.LastSeq; last >= start+cardScan {
		start = last - cardScan + 1
	}
	logged, err := consume(ctx, s.replays, jetstream.ConsumerConfig{
		FilterSubject: replaySubject + stream + ".*",
		DeliverPolicy: jetstream.DeliverByStartSequencePolicy,
		OptStartSeq:   start,
	}, cardScan)
	if err != nil {
		return Card{}, err
	}
	card := Card{Messages: []Message{}}
	for _, raw := range logged {
		var msg Message
		if err := json.Unmarshal(raw.Data(), &msg); err != nil {
			return Card{}, fmt.Errorf("decode replay of %s: %w", channel, err)
		}
		if userID != "" && msg.UserID != userID || userID == "" && !strings.EqualFold(msg.User, name) {
			continue
		}
		msg.complete()
		card.Messages = append(card.Messages, msg)
	}
	// Held messages are logged when approved, out of order; those received in
	// the same millisecond stay in the order they were logged.
	slices.Reverse(card.Messages)
	slices.SortStableFunc(card.Messages, func(a, b Message) int { return cmp.Compare(b.ReceivedAtMS, a.ReceivedAtMS) })
	if len(card.Messages) > 0 {
		// A name may have been another account's before; the latest holder counts.
		card.UserID = card.Messages[0].UserID
		card.Messages = slices.DeleteFunc(card.Messages, func(m Message) bool { return m.UserID != card.UserID })
	}
	card.Messages = card.Messages[:min(len(card.Messages), CardSize)]
	return card, nil
}

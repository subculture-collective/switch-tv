package chat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/nats-io/nats.go/jetstream"
)

// quoteRunes is how much of a message a reply to it quotes.
const quoteRunes = 80

// Reply is the message that another one answers.
type Reply struct {
	ID   string `json:"id"`
	User string `json:"user"`
	// Text is the start of the message, and empty once it is deleted.
	Text string `json:"text"`
}

// quote returns what a reply to the message with this ID carries. It looks in
// the replay log, which has every message of the channel for ReplayAge and none
// that was deleted; the channel's history has only the latest HistorySize,
// about a second of a busy channel.
func (s *Service) quote(ctx context.Context, stream, id string) (*Reply, error) {
	gone := &refusal{codeNotFound, "the message you are replying to is gone"}
	// Checked first, as a wildcard would match another message.
	if !messageIDPattern.MatchString(id) {
		return nil, gone
	}
	raw, err := s.replays.GetLastMsgForSubject(ctx, replaySubject+stream+"."+id)
	if errors.Is(err, jetstream.ErrMsgNotFound) {
		return nil, gone
	}
	if err != nil {
		return nil, fmt.Errorf("find the message replied to: %w", err)
	}
	var parent Message
	if err := json.Unmarshal(raw.Data, &parent); err != nil {
		return nil, fmt.Errorf("decode the message replied to: %w", err)
	}
	text := []rune(parent.Text)
	if len(text) > quoteRunes {
		text = append(text[:quoteRunes], '…')
	}
	return &Reply{ID: id, User: parent.User, Text: string(text)}, nil
}

// unquoteDeleted empties the quotes of messages that have been deleted since
// the reply was logged.
func (s *Service) unquoteDeleted(ctx context.Context, stream string, messages []Message) error {
	// Whether each message is still there. The ones at hand are.
	kept := map[string]bool{}
	for _, msg := range messages {
		kept[msg.ID] = true
	}
	for _, msg := range messages {
		if msg.Reply == nil {
			continue
		}
		there, known := kept[msg.Reply.ID]
		if !known {
			_, err := s.replays.GetLastMsgForSubject(ctx, replaySubject+stream+"."+msg.Reply.ID)
			if err != nil && !errors.Is(err, jetstream.ErrMsgNotFound) {
				return fmt.Errorf("find a quoted message: %w", err)
			}
			there = err == nil
			kept[msg.Reply.ID] = there
		}
		if !there {
			msg.Reply.Text = ""
		}
	}
	return nil
}

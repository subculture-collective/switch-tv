// Package chat is the chat service. It accepts messages from the Centrifugo
// gateways, stamps the server receive time and publishes them to NATS. One
// publish reaches both the gateways, which subscribe to the same subject, and
// the JetStream stream that keeps each channel's recent history.
package chat

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

const (
	// HistorySize is how many of a channel's latest messages a joining client gets.
	HistorySize = 50
	// historyAge is how long a message stays in that history.
	historyAge = 24 * time.Hour
	// historyBytes bounds the disk used by all channels together; the oldest go first.
	historyBytes = 256 << 20

	maxTextRunes  = 500
	maxNameRunes  = 32
	maxStreamName = 100

	streamName = "CHAT"
	// Channel chat:<stream> is NATS subject chat.<stream>; deploy/chat/centrifugo.json
	// maps it the same way.
	channelPrefix = "chat:"
	subjectPrefix = "chat."
)

// errInvalid marks errors caused by the client's input.
var errInvalid = errors.New("invalid")

// Stream names are dot-separated words, so each one is a literal NATS subject.
// deploy/chat/centrifugo.json limits subscriptions to the same names.
var streamPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`)

// Message is one chat message as clients receive it, live and in history.
type Message struct {
	ID      string `json:"id"`
	Channel string `json:"channel"`
	User    string `json:"user"`
	Text    string `json:"text"`
	// ReceivedAtMS is when the chat service received the message, in Unix milliseconds.
	ReceivedAtMS int64 `json:"received_at_ms"`
}

// Service sends messages and reads history.
type Service struct {
	js      jetstream.JetStream
	history jetstream.Stream
}

// New creates or updates the history stream and returns a service that uses it.
func New(ctx context.Context, nc *nats.Conn) (*Service, error) {
	js, err := jetstream.New(nc)
	if err != nil {
		return nil, err
	}
	history, err := js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{
		Name:              streamName,
		Subjects:          []string{subjectPrefix + ">"},
		MaxMsgsPerSubject: HistorySize,
		MaxAge:            historyAge,
		MaxBytes:          historyBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("create stream %s: %w", streamName, err)
	}
	return &Service{js: js, history: history}, nil
}

// send publishes a message that the service received at receivedAt.
func (s *Service) send(ctx context.Context, channel, user, text string, receivedAt time.Time) (Message, error) {
	subject, err := subjectFor(channel)
	if err != nil {
		return Message{}, err
	}
	if text, err = clean("text", text, maxTextRunes); err != nil {
		return Message{}, err
	}
	msg := Message{
		ID:           rand.Text(),
		Channel:      channel,
		User:         user,
		Text:         text,
		ReceivedAtMS: receivedAt.UnixMilli(),
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return Message{}, err
	}
	if _, err := s.js.Publish(ctx, subject, data); err != nil {
		return Message{}, fmt.Errorf("publish to %s: %w", subject, err)
	}
	return msg, nil
}

// recent returns the channel's latest messages, oldest first.
func (s *Service) recent(ctx context.Context, channel string) ([]Message, error) {
	subject, err := subjectFor(channel)
	if err != nil {
		return nil, err
	}
	consumer, err := s.history.CreateConsumer(ctx, jetstream.ConsumerConfig{
		FilterSubject:     subject,
		AckPolicy:         jetstream.AckNonePolicy,
		MemoryStorage:     true,
		InactiveThreshold: 10 * time.Second,
	})
	if err != nil {
		return nil, fmt.Errorf("read history of %s: %w", subject, err)
	}
	info := consumer.CachedInfo()
	// If this fails, the server drops the consumer after InactiveThreshold.
	defer func() { _ = s.history.DeleteConsumer(ctx, info.Name) }()

	messages := []Message{}
	if info.NumPending == 0 {
		return messages, nil
	}
	batch, err := consumer.Fetch(int(info.NumPending), jetstream.FetchMaxWait(time.Second))
	if err != nil {
		return nil, fmt.Errorf("read history of %s: %w", subject, err)
	}
	for raw := range batch.Messages() {
		var msg Message
		if err := json.Unmarshal(raw.Data(), &msg); err != nil {
			return nil, fmt.Errorf("decode history of %s: %w", subject, err)
		}
		messages = append(messages, msg)
	}
	if err := batch.Error(); err != nil {
		return nil, fmt.Errorf("read history of %s: %w", subject, err)
	}
	return messages, nil
}

// subjectFor checks a channel name and returns its NATS subject.
func subjectFor(channel string) (string, error) {
	stream, ok := strings.CutPrefix(channel, channelPrefix)
	if !ok || len(stream) > maxStreamName || !streamPattern.MatchString(stream) {
		return "", fmt.Errorf("%w channel", errInvalid)
	}
	return subjectPrefix + stream, nil
}

// clean trims a client-supplied string and checks its length and characters.
func clean(field, value string, maxRunes int) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" || utf8.RuneCountInString(value) > maxRunes || strings.ContainsFunc(value, unicode.IsControl) {
		return "", fmt.Errorf("%w %s: need 1 to %d characters on one line", errInvalid, field, maxRunes)
	}
	return value, nil
}

// Package chat is the chat service. It accepts calls from the Centrifugo
// gateways, applies moderation and limits to each message, stamps the server
// receive time, logs the message in JetStream for history and publishes it, in
// a batch with the channel's others, on the NATS subject the gateways subscribe
// to.
package chat

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"log"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

const (
	// HistorySize is how many of a channel's latest messages a joining client gets.
	HistorySize = 50
	// historyAge is how long a message, or the record of a deletion, is kept.
	historyAge = 24 * time.Hour
	// historyBytes bounds the disk used by all channels together; the oldest go first.
	historyBytes = 256 << 20
	// deletionsSize is how many of a channel's latest deletions history lists.
	deletionsSize  = 500
	deletionsBytes = 16 << 20
	// UserHistorySize is how many of a user's latest messages, in any channel,
	// moderators see.
	UserHistorySize = 50
	userLogBytes    = 64 << 20

	// DefaultUserInterval and DefaultUserBurst are the per-user rate limit when
	// Config leaves it zero.
	DefaultUserInterval = time.Second
	DefaultUserBurst    = 5

	// ReplayAge is how long messages are kept for replay beside recordings.
	ReplayAge   = 30 * 24 * time.Hour
	replayBytes = 4 << 30
	// ReplayPage is the most messages one chat:replay call returns.
	ReplayPage = 1000
	// replayLate is how long after a recording ends a replay still looks for
	// its messages: one held for review is logged when a moderator approves it,
	// with the time it was first received.
	replayLate = time.Hour
	// maxReplaySpan bounds the time one replay covers.
	maxReplaySpan = 48 * time.Hour

	maxTextRunes  = 500
	maxStreamName = 100

	logStream       = "CHAT"
	deletionsStream = "CHAT_DELETIONS"
	userLogStream   = "CHAT_USERS"
	replayStream    = "CHAT_REPLAY"
	auditStream     = "CHAT_AUDIT"
	stateBucket     = "CHAT_MODERATION"
	pendingBucket   = "CHAT_PENDING"
	// Channel chat:<stream> is NATS subject chat.<stream>, which the gateways
	// subscribe to; deploy/chat/centrifugo.json maps it the same way. The two
	// other prefixes are only the chat service's.
	channelPrefix  = "chat:"
	liveSubject    = "chat."
	logSubject     = "chatlog."
	deletedSubject = "chatdel."
	userSubject    = "chatuser."
	// chatreplay.<stream>.<message id>: one subject a message, so that a
	// deletion finds it without reading the channel.
	replaySubject = "chatreplay."
	auditSubject  = "chataudit."
)

// Stream names are dot-separated words, so each one is a literal NATS subject.
// deploy/chat/centrifugo.json limits subscriptions to the same names.
var streamPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`)

// Message is one chat message as clients receive it, live and in history.
type Message struct {
	ID      string `json:"id"`
	Channel string `json:"channel"`
	// UserID is the sender's account, which moderators time out and ban.
	UserID string `json:"user_id"`
	User   string `json:"user"`
	Text   string `json:"text"`
	// Color names the sender's name colour, one of nameColors.
	Color string `json:"color"`
	// Badges are the sender's role, if it is "streamer", "moderator" or "admin".
	Badges []string `json:"badges"`
	// Reply quotes the message this one answers, if it answers one.
	Reply *Reply `json:"reply,omitempty"`
	// ReceivedAtMS is when the chat service received the message, in Unix milliseconds.
	ReceivedAtMS int64 `json:"received_at_ms"`
	// Pending marks a message held for review. Only its sender gets it so
	// marked, in the reply to chat:send and in history.
	Pending bool `json:"pending,omitempty"`
}

// History is what a joining client gets.
type History struct {
	// Messages are the channel's latest ones, oldest first.
	Messages []Message `json:"messages"`
	// Deleted names recently deleted messages. A client that missed a deletion,
	// or sees it before this reply, removes them.
	Deleted []string `json:"deleted"`
	// Pending are the caller's own messages that wait for review, oldest first.
	Pending []Message `json:"pending"`
	// Room is the channel's rules and where the caller stands with them.
	Room Room `json:"room"`
}

// Room is a channel's rules as one caller meets them, so a client can say why
// it cannot send before it tries. Times are durations from the reply, as the
// client's clock may differ from the service's.
type Room struct {
	// SlowSeconds is the channel's slow mode interval; 0 is off.
	SlowSeconds int `json:"slow_seconds"`
	// HoldLinks is whether messages with links wait for review.
	HoldLinks bool `json:"hold_links"`
	// UserID is the caller's account, to match live time-outs and bans with;
	// empty for a guest.
	UserID string `json:"user_id"`
	// Moderator callers skip slow mode and review.
	Moderator bool `json:"moderator"`
	// Banned is whether the caller is banned from the channel.
	Banned bool `json:"banned"`
	// TimeoutMS is how long the caller's time-out has left; 0 is none.
	TimeoutMS int64 `json:"timeout_ms"`
	// SlowWaitMS is how long the caller must wait to send in slow mode.
	SlowWaitMS int64 `json:"slow_wait_ms"`
}

// Config sets the limits. The zero value has no blocklist and the default rate
// limit and batching.
type Config struct {
	// Blocklist holds words and phrases that no message may contain.
	Blocklist []string
	// A user may send UserBurst messages at once, then one every UserInterval.
	UserInterval time.Duration
	UserBurst    int
	// BatchInterval is how often clients get a channel's new messages, from
	// MinBatchInterval to MaxBatchInterval.
	BatchInterval time.Duration
	// BatchRate is how many messages a second a channel delivers live; over it,
	// clients get a sample and the count of the others.
	BatchRate int
	// Classifier, if set, scores each message from users who are not
	// moderators. Above HoldScore, the message waits for review. If it fails
	// or takes longer than ClassifyTimeout, the message is sent.
	Classifier      Classifier
	HoldScore       float64
	ClassifyTimeout time.Duration
}

// Service sends and moderates messages and reads history.
type Service struct {
	nc                 *nats.Conn
	js                 jetstream.JetStream
	history, deletions jetstream.Stream
	// users holds each user's latest messages, and audit every moderator action.
	users, audit jetstream.Stream
	// replay holds every channel's messages for ReplayAge.
	replays jetstream.Stream
	// state holds bans, time-outs, slow mode and link rules.
	state jetstream.KeyValue
	// pending holds the messages waiting for review.
	pending   jetstream.KeyValue
	blocklist blocklist
	perUser   *ratelimit.Limiter
	// lookups limits cards the same way, on a count of its own so that opening
	// them does not cost a viewer their messages.
	lookups *ratelimit.Limiter
	slow    pacer

	classifier      Classifier
	holdScore       float64
	classifyTimeout time.Duration

	batches       *batcher
	batchInterval time.Duration
	// closing stops deliver, which closes delivered when it has.
	closing, delivered chan struct{}
}

// New creates or updates the JetStream streams and bucket and returns a
// service that uses them. The caller must Close it.
func New(ctx context.Context, nc *nats.Conn, cfg Config) (*Service, error) {
	s, err := newService(cfg)
	if err != nil {
		return nil, err
	}
	s.nc = nc
	if s.js, err = jetstream.New(nc); err != nil {
		return nil, err
	}
	s.history, err = s.js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{
		Name:              logStream,
		Subjects:          []string{logSubject + ">"},
		MaxMsgsPerSubject: HistorySize,
		MaxAge:            historyAge,
		MaxBytes:          historyBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("create stream %s: %w", logStream, err)
	}
	s.deletions, err = s.js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{
		Name:              deletionsStream,
		Subjects:          []string{deletedSubject + ">"},
		MaxMsgsPerSubject: deletionsSize,
		MaxAge:            historyAge,
		MaxBytes:          deletionsBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("create stream %s: %w", deletionsStream, err)
	}
	s.users, err = s.js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{
		Name:              userLogStream,
		Subjects:          []string{userSubject + ">"},
		MaxMsgsPerSubject: UserHistorySize,
		MaxAge:            historyAge,
		MaxBytes:          userLogBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("create stream %s: %w", userLogStream, err)
	}
	s.replays, err = s.js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{
		Name:     replayStream,
		Subjects: []string{replaySubject + ">"},
		MaxAge:   ReplayAge,
		MaxBytes: replayBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("create stream %s: %w", replayStream, err)
	}
	s.audit, err = s.js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{
		Name:     auditStream,
		Subjects: []string{auditSubject + ">"},
		MaxAge:   auditAge,
		MaxBytes: auditBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("create stream %s: %w", auditStream, err)
	}
	s.state, err = s.js.CreateOrUpdateKeyValue(ctx, jetstream.KeyValueConfig{Bucket: stateBucket})
	if err != nil {
		return nil, fmt.Errorf("create bucket %s: %w", stateBucket, err)
	}
	s.pending, err = s.js.CreateOrUpdateKeyValue(ctx, jetstream.KeyValueConfig{
		Bucket:   pendingBucket,
		TTL:      heldAge,
		MaxBytes: heldBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("create bucket %s: %w", pendingBucket, err)
	}
	go s.deliver(s.batchInterval)
	return s, nil
}

// newService returns a service that is not connected to NATS yet.
func newService(cfg Config) (*Service, error) {
	blocked, err := newBlocklist(cfg.Blocklist)
	if err != nil {
		return nil, err
	}
	if cfg.UserInterval <= 0 {
		cfg.UserInterval = DefaultUserInterval
	}
	if cfg.UserBurst <= 0 {
		cfg.UserBurst = DefaultUserBurst
	}
	if cfg.BatchInterval == 0 {
		cfg.BatchInterval = DefaultBatchInterval
	}
	if cfg.BatchInterval < MinBatchInterval || cfg.BatchInterval > MaxBatchInterval {
		return nil, fmt.Errorf("batch interval %s: need %s to %s", cfg.BatchInterval, MinBatchInterval, MaxBatchInterval)
	}
	if cfg.BatchRate <= 0 {
		cfg.BatchRate = DefaultBatchRate
	}
	if cfg.HoldScore == 0 {
		cfg.HoldScore = DefaultHoldScore
	}
	if cfg.ClassifyTimeout <= 0 {
		cfg.ClassifyTimeout = DefaultClassifyTimeout
	}
	return &Service{
		blocklist:       blocked,
		perUser:         ratelimit.New(cfg.UserInterval, cfg.UserBurst),
		lookups:         ratelimit.New(cfg.UserInterval, cfg.UserBurst),
		classifier:      cfg.Classifier,
		holdScore:       cfg.HoldScore,
		classifyTimeout: cfg.ClassifyTimeout,
		batches:         newBatcher(cfg.BatchRate),
		batchInterval:   cfg.BatchInterval,
		closing:         make(chan struct{}),
		delivered:       make(chan struct{}),
	}, nil
}

// send moderates a message that the service received at receivedAt, then
// holds it for review, or logs it and queues it for the channel's next batch.
// replyTo, if set, is the message it answers.
func (s *Service) send(ctx context.Context, channel string, from caller, text, replyTo string, receivedAt time.Time) (Message, error) {
	stream, err := streamFor(channel)
	if err != nil {
		return Message{}, err
	}
	if text, err = cleanText(text); err != nil {
		return Message{}, err
	}
	if from.id == "" {
		return Message{}, &refusal{codeSignIn, "sign in to send messages"}
	}
	if ok, wait := s.perUser.Allow(from.id, receivedAt); !ok {
		return Message{}, &refusal{codeTooFast, "you are sending too fast; try again in " + roundUp(wait)}
	}
	if err := s.checkRestrictions(ctx, stream, from.id, receivedAt); err != nil {
		return Message{}, err
	}
	if s.blocklist.matches(text) {
		return Message{}, &refusal{codeBlocked, "your message contains a blocked term"}
	}
	// Before slow mode, which counts the message: a refused reply costs no wait.
	var reply *Reply
	if replyTo != "" {
		if reply, err = s.quote(ctx, stream, replyTo); err != nil {
			return Message{}, err
		}
	}
	if !from.moderator() {
		if err := s.checkSlowMode(ctx, stream, from.id, receivedAt); err != nil {
			return Message{}, err
		}
	}
	msg := Message{
		ID:           rand.Text(),
		Channel:      channel,
		UserID:       from.id,
		User:         from.name,
		Text:         text,
		Color:        colorFor(from.id),
		Badges:       badgesFor(from.role),
		Reply:        reply,
		ReceivedAtMS: receivedAt.UnixMilli(),
	}
	// Moderators are the reviewers, so their messages are not held.
	if !from.moderator() {
		held, hold, err := s.screen(ctx, stream, msg)
		if err != nil {
			return Message{}, err
		}
		if hold {
			if err := s.hold(ctx, stream, held); err != nil {
				return Message{}, err
			}
			msg.Pending = true
			return msg, nil
		}
	}
	if err := s.fanOut(ctx, stream, msg); err != nil {
		return Message{}, err
	}
	return msg, nil
}

// fanOut logs a message and queues it for the channel's next batch.
func (s *Service) fanOut(ctx context.Context, stream string, msg Message) error {
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	// Logged first: whatever a client has seen, history and moderators can find.
	if _, err := s.js.Publish(ctx, logSubject+stream, data); err != nil {
		return fmt.Errorf("log message in %s: %w", msg.Channel, err)
	}
	// Nor does the live channel need the replay's.
	if _, err := s.js.Publish(ctx, replaySubject+stream+"."+msg.ID, data); err != nil {
		log.Printf("log message in %s for replay: %v", msg.Channel, err)
	}
	// History does not need the user's copy, so the message goes out without it.
	if userIDPattern.MatchString(msg.UserID) {
		if _, err := s.js.Publish(ctx, userSubject+msg.UserID, data); err != nil {
			log.Printf("log message of user %s: %v", msg.UserID, err)
		}
	}
	s.batches.add(stream, msg, time.Now())
	return nil
}

// recent returns the channel's history, and the caller's held messages.
func (s *Service) recent(ctx context.Context, channel string, from caller) (History, error) {
	stream, err := streamFor(channel)
	if err != nil {
		return History{}, err
	}
	// Read before the messages: one approved in between is in both, and the
	// client drops the repeat. Read after, it would be in neither.
	pending := []Message{}
	if from.id != "" {
		if pending, err = s.pendingFor(ctx, stream, from.id); err != nil {
			return History{}, err
		}
	}
	logged, err := read(ctx, s.history, logSubject+stream)
	if err != nil {
		return History{}, err
	}
	// Read after the messages, so that a deletion made in between is applied.
	removed, err := read(ctx, s.deletions, deletedSubject+stream)
	if err != nil {
		return History{}, err
	}
	room, err := s.room(ctx, stream, from, time.Now())
	if err != nil {
		return History{}, err
	}
	history := History{Messages: []Message{}, Deleted: []string{}, Pending: pending, Room: room}
	for _, raw := range removed {
		var event Event
		if err := json.Unmarshal(raw.Data(), &event); err != nil {
			return History{}, fmt.Errorf("decode deletions of %s: %w", channel, err)
		}
		history.Deleted = append(history.Deleted, event.ID)
	}
	for _, raw := range logged {
		var msg Message
		if err := json.Unmarshal(raw.Data(), &msg); err != nil {
			return History{}, fmt.Errorf("decode history of %s: %w", channel, err)
		}
		msg.complete()
		if msg.Reply != nil && slices.Contains(history.Deleted, msg.Reply.ID) {
			msg.Reply.Text = ""
		}
		if !slices.Contains(history.Deleted, msg.ID) {
			history.Messages = append(history.Messages, msg)
		}
	}
	return history, nil
}

// Replay is one page of a channel's messages from a stretch of time.
type Replay struct {
	// Messages were received in the stretch, in the order they were logged.
	// Deleted ones are left out.
	Messages []Message `json:"messages"`
	// Next, when not 0, is the `after` that asks for the next page.
	Next uint64 `json:"next,omitempty"`
}

// replay returns the messages a channel received from fromMS to toMS (Unix
// milliseconds), for playing back beside a recording. after continues from a
// page's Next.
func (s *Service) replay(ctx context.Context, channel string, fromMS, toMS int64, after uint64) (Replay, error) {
	stream, err := streamFor(channel)
	if err != nil {
		return Replay{}, err
	}
	from, to := time.UnixMilli(fromMS), time.UnixMilli(toMS)
	if fromMS <= 0 || !to.After(from) || to.Sub(from) > maxReplaySpan {
		return Replay{}, &refusal{codeBadRequest, fmt.Sprintf("need from_ms before to_ms, at most %s apart", maxReplaySpan)}
	}
	config := jetstream.ConsumerConfig{
		FilterSubject: replaySubject + stream + ".*",
		DeliverPolicy: jetstream.DeliverByStartTimePolicy,
		OptStartTime:  &from,
	}
	if after > 0 {
		config.DeliverPolicy, config.OptStartTime, config.OptStartSeq = jetstream.DeliverByStartSequencePolicy, nil, after+1
	}
	logged, err := consume(ctx, s.replays, config, ReplayPage)
	if err != nil {
		return Replay{}, err
	}
	page := Replay{Messages: []Message{}}
	for _, raw := range logged {
		meta, err := raw.Metadata()
		if err != nil {
			return Replay{}, err
		}
		if meta.Timestamp.After(to.Add(replayLate)) {
			return page, s.unquoteDeleted(ctx, stream, page.Messages)
		}
		page.Next = meta.Sequence.Stream
		var msg Message
		if err := json.Unmarshal(raw.Data(), &msg); err != nil {
			return Replay{}, fmt.Errorf("decode replay of %s: %w", channel, err)
		}
		msg.complete()
		if msg.ReceivedAtMS >= fromMS && msg.ReceivedAtMS <= toMS {
			page.Messages = append(page.Messages, msg)
		}
	}
	if len(logged) < ReplayPage {
		page.Next = 0
	}
	return page, s.unquoteDeleted(ctx, stream, page.Messages)
}

// read returns what a stream holds on one subject, oldest first.
func read(ctx context.Context, stream jetstream.Stream, subject string) ([]jetstream.Msg, error) {
	return consume(ctx, stream, jetstream.ConsumerConfig{FilterSubject: subject}, 0)
}

// consume returns up to limit messages, or with 0 all, that a consumer with
// this filter and start delivers, oldest first.
func consume(ctx context.Context, stream jetstream.Stream, config jetstream.ConsumerConfig, limit int) ([]jetstream.Msg, error) {
	subject := config.FilterSubject
	config.AckPolicy = jetstream.AckNonePolicy
	config.MemoryStorage = true
	config.InactiveThreshold = 10 * time.Second
	consumer, err := stream.CreateConsumer(ctx, config)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", subject, err)
	}
	info := consumer.CachedInfo()
	// If this fails, the server drops the consumer after InactiveThreshold.
	defer func() { _ = stream.DeleteConsumer(ctx, info.Name) }()

	n := int(info.NumPending)
	if limit > 0 {
		n = min(n, limit)
	}
	if n == 0 {
		return nil, nil
	}
	batch, err := consumer.Fetch(n, jetstream.FetchMaxWait(time.Second))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", subject, err)
	}
	var messages []jetstream.Msg
	for msg := range batch.Messages() {
		messages = append(messages, msg)
	}
	if err := batch.Error(); err != nil {
		return nil, fmt.Errorf("read %s: %w", subject, err)
	}
	return messages, nil
}

// streamFor checks a channel name and returns the stream it belongs to.
func streamFor(channel string) (string, error) {
	stream, ok := strings.CutPrefix(channel, channelPrefix)
	if !ok || len(stream) > maxStreamName || !streamPattern.MatchString(stream) {
		return "", &refusal{codeBadRequest, "invalid channel"}
	}
	return stream, nil
}

// cleanText trims a message and checks its length and characters.
func cleanText(text string) (string, error) {
	text = strings.TrimSpace(text)
	if text == "" || utf8.RuneCountInString(text) > maxTextRunes || strings.ContainsFunc(text, unicode.IsControl) {
		return "", &refusal{codeBadRequest, fmt.Sprintf("invalid text: need 1 to %d characters on one line", maxTextRunes)}
	}
	return text, nil
}

// roundUp writes a wait in whole seconds, never less than it is.
func roundUp(wait time.Duration) string {
	return ((wait + time.Second - 1).Truncate(time.Second)).String()
}

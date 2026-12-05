package chat

import (
	"encoding/json"
	"fmt"
	"log"
	"math/rand/v2"
	"slices"
	"sync"
	"time"
)

const (
	// Clients get a channel's messages in batches, this often while there are any.
	MinBatchInterval     = 100 * time.Millisecond
	MaxBatchInterval     = 250 * time.Millisecond
	DefaultBatchInterval = 150 * time.Millisecond
	// DefaultBatchRate is how many messages a second a channel delivers live
	// before clients get a sample.
	DefaultBatchRate = 30
)

// Batch is the messages a channel's clients get at once.
type Batch struct {
	// Type is "batch".
	Type    string `json:"type"`
	Channel string `json:"channel"`
	// Messages are oldest first.
	Messages []Message `json:"messages"`
	// Dropped counts the messages left out of this batch because the channel is
	// over its rate. They are in history.
	Dropped int `json:"dropped"`
}

// batcher collects each channel's accepted messages and releases them in
// batches. A channel delivers rate messages a second, and up to a second's
// worth at once after a quiet spell; beyond that it delivers a random sample.
// It counts per chat service instance.
type batcher struct {
	rate float64

	mu       sync.Mutex
	channels map[string]*queue // by stream
}

type queue struct {
	waiting []Message
	// allowance is how many messages the channel may deliver as of refilled.
	allowance float64
	refilled  time.Time
}

func newBatcher(rate int) *batcher {
	return &batcher{rate: float64(rate), channels: map[string]*queue{}}
}

func (b *batcher) add(stream string, msg Message, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	q, ok := b.channels[stream]
	if !ok {
		q = &queue{allowance: b.rate, refilled: now}
		b.channels[stream] = q
	}
	q.waiting = append(q.waiting, msg)
}

// remove takes a deleted message out of the next batch.
func (b *batcher) remove(stream, id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if q, ok := b.channels[stream]; ok {
		q.waiting = slices.DeleteFunc(q.waiting, func(m Message) bool { return m.ID == id })
	}
}

// flush hands each channel's batch to publish.
func (b *batcher) flush(now time.Time, publish func(stream string, batch Batch)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for stream, q := range b.channels {
		q.allowance = min(b.rate, q.allowance+b.rate*now.Sub(q.refilled).Seconds())
		q.refilled = now
		if len(q.waiting) == 0 {
			// With a full allowance again, it is no different from a new queue.
			if q.allowance == b.rate {
				delete(b.channels, stream)
			}
			continue
		}
		kept := sample(q.waiting, int(q.allowance))
		q.allowance -= float64(len(kept))
		publish(stream, Batch{
			Type:     "batch",
			Channel:  channelPrefix + stream,
			Messages: kept,
			Dropped:  len(q.waiting) - len(kept),
		})
		q.waiting = nil
	}
}

// sample returns n of the messages, picked at random, in their order; or all of
// them if there are no more than n.
func sample(messages []Message, n int) []Message {
	if len(messages) <= n {
		return messages
	}
	picked := rand.Perm(len(messages))[:n]
	slices.Sort(picked)
	kept := make([]Message, n)
	for i, at := range picked {
		kept[i] = messages[at]
	}
	return kept
}

// deliver publishes the batches every interval until Close.
func (s *Service) deliver(interval time.Duration) {
	defer close(s.delivered)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	flush := func(now time.Time) {
		s.batches.flush(now, func(stream string, batch Batch) {
			data, err := json.Marshal(batch)
			if err == nil {
				err = s.nc.Publish(liveSubject+stream, data)
			}
			if err != nil {
				log.Print(fmt.Errorf("publish %d messages to %s: %w", len(batch.Messages), batch.Channel, err))
			}
		})
	}
	for {
		select {
		case now := <-ticker.C:
			flush(now)
		case <-s.closing:
			flush(time.Now())
			return
		}
	}
}

// Close publishes the messages still waiting for a batch. Call it once, when
// no more calls are being served.
func (s *Service) Close() {
	close(s.closing)
	<-s.delivered
}

package chat

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

const (
	// auditAge and auditBytes bound the audit log; the oldest entries go first.
	auditAge   = 365 * 24 * time.Hour
	auditBytes = 1 << 30
	// AuditPage is how many entries of the audit log one call returns.
	AuditPage = 100
	// The audit log's subjects: an action against a user, or on a whole channel.
	auditUserSubject    = auditSubject + "user."
	auditChannelSubject = auditSubject + "channel"
)

// Action is a moderator action as the audit log keeps it: who did what, and
// when (AtMS).
type Action struct {
	Event
	ModeratorID string `json:"moderator_id"`
	// Moderator is the moderator's display name at the time.
	Moderator string `json:"moderator"`
	// User is the display name of UserID, if the service had a message of theirs.
	User string `json:"user,omitempty"`
	// Seq is the entry's place in the log.
	Seq uint64 `json:"seq,omitempty"`
}

// UserHistory is what moderators see of one user.
type UserHistory struct {
	UserID string `json:"user_id"`
	// Messages are the user's latest, in any channel, newest first. Deleted
	// messages are not among them.
	Messages []Message `json:"messages"`
	// Actions are the latest moderator actions against the user, newest first.
	Actions []Action `json:"actions"`
}

// AuditLog is a page of the audit log.
type AuditLog struct {
	// Actions are newest first.
	Actions []Action `json:"actions"`
	// Before is the Seq to ask for the next, older page; 0 if there is none.
	Before uint64 `json:"before,omitempty"`
}

// record adds a moderator action to the audit log.
func (s *Service) record(ctx context.Context, done Action) error {
	subject := auditChannelSubject
	if done.UserID != "" {
		subject = auditUserSubject + done.UserID
	}
	data, err := json.Marshal(done)
	if err != nil {
		return err
	}
	if _, err := s.js.Publish(ctx, subject, data); err != nil {
		return fmt.Errorf("audit log: %w", err)
	}
	return nil
}

// userName returns the display name on the user's latest message, or "" if
// the service has none.
func (s *Service) userName(ctx context.Context, userID string) string {
	raw, err := s.users.GetLastMsgForSubject(ctx, userSubject+userID)
	if err != nil {
		return ""
	}
	var msg Message
	if json.Unmarshal(raw.Data, &msg) != nil {
		return ""
	}
	return msg.User
}

// userHistory returns a user's latest messages and the actions against them.
func (s *Service) userHistory(ctx context.Context, by caller, userID string) (UserHistory, error) {
	if !by.moderator() {
		return UserHistory{}, &refusal{codeForbidden, "only moderators can do that"}
	}
	if !userIDPattern.MatchString(userID) {
		return UserHistory{}, &refusal{codeBadRequest, "invalid user id"}
	}
	history := UserHistory{UserID: userID, Messages: []Message{}, Actions: []Action{}}
	logged, err := read(ctx, s.users, userSubject+userID)
	if err != nil {
		return UserHistory{}, err
	}
	for _, raw := range slices.Backward(logged) {
		var msg Message
		if err := json.Unmarshal(raw.Data(), &msg); err != nil {
			return UserHistory{}, fmt.Errorf("decode messages of %s: %w", userID, err)
		}
		history.Messages = append(history.Messages, msg)
	}
	actions, err := read(ctx, s.audit, auditUserSubject+userID)
	if err != nil {
		return UserHistory{}, err
	}
	for _, raw := range slices.Backward(actions) {
		if len(history.Actions) == UserHistorySize {
			break
		}
		action, err := decodeAction(raw)
		if err != nil {
			return UserHistory{}, err
		}
		history.Actions = append(history.Actions, action)
	}
	return history, nil
}

// auditLog returns the page of the audit log before the entry with this Seq,
// or the latest page if it is 0. Only admins may read it.
func (s *Service) auditLog(ctx context.Context, by caller, before uint64) (AuditLog, error) {
	if !by.admin() {
		return AuditLog{}, &refusal{codeForbidden, "only admins can do that"}
	}
	page := AuditLog{Actions: []Action{}}
	info, err := s.audit.Info(ctx)
	if err != nil {
		return AuditLog{}, fmt.Errorf("read audit log: %w", err)
	}
	// Nothing is removed from the log but its oldest entries, so its sequence
	// numbers have no gaps from FirstSeq to LastSeq.
	first, end := info.State.FirstSeq, info.State.LastSeq+1
	if before > 0 && before < end {
		end = before
	}
	if info.State.Msgs == 0 || end <= first {
		return page, nil
	}
	start := first
	if end-first > AuditPage {
		start = end - AuditPage
	}
	logged, err := consume(ctx, s.audit, jetstream.ConsumerConfig{
		FilterSubject: auditSubject + ">",
		DeliverPolicy: jetstream.DeliverByStartSequencePolicy,
		OptStartSeq:   start,
	}, int(end-start))
	if err != nil {
		return AuditLog{}, err
	}
	for _, raw := range slices.Backward(logged) {
		action, err := decodeAction(raw)
		if err != nil {
			return AuditLog{}, err
		}
		if action.Seq < end {
			page.Actions = append(page.Actions, action)
		}
	}
	if start > first {
		page.Before = start
	}
	return page, nil
}

func decodeAction(raw jetstream.Msg) (Action, error) {
	var action Action
	if err := json.Unmarshal(raw.Data(), &action); err != nil {
		return Action{}, fmt.Errorf("decode audit log: %w", err)
	}
	meta, err := raw.Metadata()
	if err != nil {
		return Action{}, fmt.Errorf("audit log: %w", err)
	}
	action.Seq = meta.Sequence.Stream
	return action, nil
}

// Package ingest is the ingest gateway's key check. It sits in front of the
// `moq import` listeners that services/ingest/ingest.sh starts, asks the control
// plane whether the stream key a streamer sends may publish that listener's
// broadcast, and passes the connection on only if it may.
//
// SRT carries the key as the stream id, WHIP as the bearer token and RTMP as the
// stream name. The key never reaches a listener, and the gateway never logs one.
package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

// Grant is what the control plane says a valid key may do.
type Grant struct {
	UserID string `json:"user_id"`
	Name   string `json:"name"`
	// The only broadcast the key may publish.
	Broadcast string `json:"broadcast"`
}

// Authorizer checks a stream key.
type Authorizer interface {
	// Authorize returns ErrDenied for a missing, unknown or replaced key, and
	// another error when it could not decide.
	Authorize(ctx context.Context, key string) (*Grant, error)
}

// ErrDenied means the key may not publish.
var ErrDenied = errors.New("stream key refused")

// Control asks controld's internal API, which auth.Service.InternalHandler serves.
type Control struct {
	// URL is the internal API's root, such as http://127.0.0.1:4485.
	URL    string
	Client *http.Client
}

// Authorize implements Authorizer.
func (c *Control) Authorize(ctx context.Context, key string) (*Grant, error) {
	if key == "" {
		return nil, ErrDenied
	}
	body, _ := json.Marshal(map[string]string{"key": key})
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.URL+"/internal/ingest/authorize", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	client := c.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		// The key is in the body, which the error does not quote.
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	switch resp.StatusCode {
	case http.StatusOK:
		var g Grant
		if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&g); err != nil || g.Broadcast == "" {
			return nil, fmt.Errorf("control plane: unreadable grant")
		}
		return &g, nil
	case http.StatusForbidden:
		return nil, ErrDenied
	default:
		return nil, fmt.Errorf("control plane: %s", resp.Status)
	}
}

// decision is the outcome of checking a key for one broadcast.
type decision int

const (
	allowed decision = iota
	// No key, or one the control plane refused.
	unauthorized
	// A valid key for another broadcast.
	forbidden
	// The control plane could not be asked.
	unavailable
)

// check decides whether key may publish broadcast. A nil Authorizer lets
// everything through, for local runs with INGEST_AUTH=off.
func check(ctx context.Context, auth Authorizer, broadcast, key string) decision {
	if auth == nil {
		return allowed
	}
	grant, err := auth.Authorize(ctx, key)
	switch {
	case errors.Is(err, ErrDenied):
		return unauthorized
	case err != nil:
		logf("%s: cannot check a stream key: %v", broadcast, err)
		return unavailable
	case grant.Broadcast != broadcast:
		return forbidden
	}
	return allowed
}

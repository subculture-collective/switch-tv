package directory

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// The list of a few thousand broadcasts.
const maxAnnouncedBytes = 1 << 20

// Relay reads what a moq-relay announces from its HTTP listener.
type Relay struct {
	announced string
}

// NewRelay returns the relay at an http or https URL. A query, such as the jwt
// parameter of a relay that needs a token to subscribe, goes with every request.
// The relay must allow that request to subscribe to every channel.
func NewRelay(raw string) (*Relay, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		// The URL may hold a token, so it is not quoted.
		return nil, errors.New("relay URL: need http(s)://host[:port]")
	}
	return &Relay{announced: u.JoinPath("announced").String()}, nil
}

// Announced returns the broadcasts the relay has now. Its errors never quote the
// URL, which may hold a token.
func (r *Relay) Announced(ctx context.Context) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, r.announced, nil)
	if err != nil {
		return nil, errors.New("relay announcements: bad URL")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		var withURL *url.Error
		if errors.As(err, &withURL) {
			err = withURL.Err
		}
		return nil, fmt.Errorf("relay announcements: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("relay announcements: %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAnnouncedBytes+1))
	if err != nil {
		return nil, fmt.Errorf("relay announcements: %w", err)
	}
	if len(body) > maxAnnouncedBytes {
		return nil, errors.New("relay announcements: the list is too long")
	}
	// One broadcast per line.
	return strings.Fields(string(body)), nil
}

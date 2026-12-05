package auth

import (
	"context"
	"net/http"
	"strings"
)

// ChannelNames returns the display name of each of broadcasts that is a user's
// channel, keyed by broadcast. A user has a channel while their role lets them
// stream.
func (s *Service) ChannelNames(ctx context.Context, broadcasts []string) (map[string]string, error) {
	var candidates []string
	for _, broadcast := range broadcasts {
		if name, ok := strings.CutSuffix(broadcast, ".hang"); ok {
			candidates = append(candidates, name)
		}
	}
	names := map[string]string{}
	if len(candidates) == 0 {
		return names, nil
	}
	rows, err := s.db.Query(ctx,
		"SELECT name FROM users WHERE lower(name) = ANY($1) AND role IN ('streamer', 'admin')", candidates)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names[Broadcast(name)] = name
	}
	return names, rows.Err()
}

// ClientIP is the address a request counts against in limits: the peer's, or
// with Config.TrustProxy the one the proxy reports.
func (s *Service) ClientIP(r *http.Request) string {
	return s.clientIP(r)
}

package livekit

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// APIURL turns LiveKit's signalling URL, ws(s)://host, into the URL of its
// server API on the same host, http(s)://host.
func APIURL(signalling string) (string, error) {
	u, err := url.Parse(signalling)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "ws":
		u.Scheme = "http"
	case "wss":
		u.Scheme = "https"
	default:
		return "", fmt.Errorf("livekit: %q is not a ws(s) URL", signalling)
	}
	u.Path, u.RawQuery = "", ""
	return u.String(), nil
}

// LiveRooms returns the rooms on the server at apiURL that someone publishes
// to, through the RoomService's ListRooms call:
// https://docs.livekit.io/reference/server/server-apis/#listrooms
func LiveRooms(ctx context.Context, client *http.Client, apiURL, apiKey string, secret []byte) (map[string]bool, error) {
	if len(secret) < MinSecretBytes {
		return nil, errors.New("livekit: API secret too short")
	}
	now := time.Now()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"iss":   apiKey,
		"nbf":   now.Add(-10 * time.Second).Unix(),
		"exp":   now.Add(time.Minute).Unix(),
		"video": map[string]bool{"roomList": true},
	}).SignedString(secret)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiURL+"/twirp/livekit.RoomService/ListRooms", bytes.NewReader([]byte("{}")))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("livekit: list rooms: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, fmt.Errorf("livekit: list rooms: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("livekit: list rooms: %s", resp.Status)
	}
	// LiveKit writes the protobuf field names.
	var reply struct {
		Rooms []struct {
			Name          string `json:"name"`
			NumPublishers int    `json:"num_publishers"`
		} `json:"rooms"`
	}
	if err := json.Unmarshal(body, &reply); err != nil {
		return nil, fmt.Errorf("livekit: list rooms: %w", err)
	}
	live := map[string]bool{}
	for _, r := range reply.Rooms {
		if r.NumPublishers > 0 {
			live[r.Name] = true
		}
	}
	return live, nil
}

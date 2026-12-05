// Package livekit makes the access tokens that let someone join a Stage room on
// our LiveKit server. A token is an HS256 JWT signed with the server's API
// secret, in the format https://docs.livekit.io/frontends/authentication/tokens/
// describes. What the holder may do in the room comes from their role.
package livekit

import (
	"errors"
	"fmt"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// MinSecretBytes is the shortest API secret LiveKit accepts.
const MinSecretBytes = 32

// Role is what a participant may do in a room.
type Role string

const (
	// Streamer owns the room: camera, microphone and screen share.
	Streamer Role = "streamer"
	// Guest came in on an invite: camera and microphone only.
	Guest Role = "guest"
	// Compositor watches every guest, unseen, and mixes them into the program
	// feed (#66). controld issues it to the mixer on its internal API.
	Compositor Role = "compositor"
	// FrontRow watches the room directly, unseen, for the lowest delay: a
	// viewer in a front-row seat (#89).
	FrontRow Role = "front_row"
)

// grant is the "video" claim: https://docs.livekit.io/reference/server/server-apis/#videogrant
// The publish and subscribe fields are always written, since LiveKit treats a
// missing one as true.
type grant struct {
	Room              string   `json:"room"`
	RoomJoin          bool     `json:"roomJoin"`
	CanPublish        bool     `json:"canPublish"`
	CanPublishSources []string `json:"canPublishSources,omitempty"`
	CanPublishData    bool     `json:"canPublishData"`
	CanSubscribe      bool     `json:"canSubscribe"`
	// Hidden participants are not shown to the others in the room.
	Hidden bool `json:"hidden,omitempty"`
}

func grantFor(role Role, room string) (grant, error) {
	g := grant{Room: room, RoomJoin: true, CanSubscribe: true}
	switch role {
	case Streamer:
		g.CanPublish = true
		g.CanPublishSources = []string{"camera", "microphone", "screen_share", "screen_share_audio"}
		g.CanPublishData = true
	case Guest:
		g.CanPublish = true
		g.CanPublishSources = []string{"camera", "microphone"}
		g.CanPublishData = true
	case Compositor, FrontRow:
		g.Hidden = true
	default:
		return g, fmt.Errorf("livekit: unknown role %q", role)
	}
	return g, nil
}

// Participant is who a token is for.
type Participant struct {
	// Identity is unique in the room; a second connection with the same one
	// replaces the first.
	Identity string
	// Name is shown to the others.
	Name string
	Role Role
}

// Sign returns a token that joins room as p, valid until expires. LiveKit
// checks the expiry when the participant connects and renews the token itself
// while they stay.
func Sign(apiKey string, secret []byte, room string, p Participant, expires time.Time) (string, error) {
	if len(secret) < MinSecretBytes {
		return "", errors.New("livekit: API secret too short")
	}
	g, err := grantFor(p.Role, room)
	if err != nil {
		return "", err
	}
	now := time.Now()
	return jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"iss":   apiKey,
		"sub":   p.Identity,
		"name":  p.Name,
		"nbf":   now.Add(-10 * time.Second).Unix(),
		"exp":   expires.Unix(),
		"video": g,
		// The page reads the role from here to label guests.
		"attributes": map[string]string{"role": string(p.Role)},
	}).SignedString(secret)
}

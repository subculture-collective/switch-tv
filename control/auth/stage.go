package auth

import (
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/subculture-collective/switch-tv/control/internal/livekit"
)

// Stage rooms are LiveKit rooms where a streamer talks with guests (spike S7).
// Each streamer has one, named after them. LiveKit admits only holders of a
// token signed with its API secret, and controld issues those: to the streamer
// for their own room, and to anyone who brings a valid invite to it.
//
// An invite is a random 256-bit token in a link, stored as its SHA-256. It
// works for anyone who has the link until it expires or the streamer revokes
// their links. It admits new guests only: someone already in the room stays
// after it expires.

const (
	// stageTokenTTL is how long a join token may wait before it is used.
	// LiveKit renews it itself once the participant is in.
	stageTokenTTL = 10 * time.Minute

	defaultInviteTTL = time.Hour
	minInviteTTL     = 5 * time.Minute
	maxInviteTTL     = 24 * time.Hour
)

// StageConfig is the LiveKit server that hosts Stage rooms.
type StageConfig struct {
	// URL is where browsers reach LiveKit's signalling, such as
	// wss://stage.subcult.tv.
	URL       string
	APIKey    string
	APISecret []byte
	// FrontRowSeats is how many viewers of each stream may watch its room
	// directly (frontrow.go); 0 turns the front row off.
	FrontRowSeats int
}

func (c StageConfig) check() error {
	if c.URL == "" && c.APIKey == "" && len(c.APISecret) == 0 {
		return nil
	}
	u, err := url.Parse(c.URL)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" {
		return fmt.Errorf("LiveKit URL %q: need ws(s)://host[:port]", c.URL)
	}
	if c.APIKey == "" {
		return errors.New("LiveKit API key missing")
	}
	if n := len(c.APISecret); n < livekit.MinSecretBytes {
		return fmt.Errorf("LiveKit API secret: %d bytes, need at least %d", n, livekit.MinSecretBytes)
	}
	if c.FrontRowSeats < 0 {
		return errors.New("front row seats: need 0 or more")
	}
	return nil
}

// stageRoom is the LiveKit room of the user with this display name.
func stageRoom(name string) string {
	return strings.ToLower(name)
}

type stageJoin struct {
	Room      string    `json:"room"`
	URL       string    `json:"url"`
	Token     string    `json:"token"`
	Identity  string    `json:"identity"`
	ExpiresAt time.Time `json:"expires_at"`
}

// stageToken answers with a token that joins room as p, or 503 when there is
// no LiveKit server.
func (s *Service) stageToken(w http.ResponseWriter, room string, p livekit.Participant) {
	expires := time.Now().Add(stageTokenTTL)
	token, err := livekit.Sign(s.cfg.Stage.APIKey, s.cfg.Stage.APISecret, room, p, expires)
	if err != nil {
		s.internal(w, "sign stage token", err)
		return
	}
	writeJSON(w, http.StatusOK, stageJoin{Room: room, URL: s.cfg.Stage.URL, Token: token, Identity: p.Identity, ExpiresAt: expires.UTC()})
}

// stageReady answers 503 when no LiveKit server is configured.
func (s *Service) stageReady(w http.ResponseWriter) bool {
	if s.cfg.Stage.APIKey == "" {
		writeError(w, http.StatusServiceUnavailable, "the stage is not configured")
		return false
	}
	return true
}

// openStage gives the streamer a token for their own room. LiveKit creates the
// room when the first participant joins.
func (s *Service) openStage(w http.ResponseWriter, r *http.Request) {
	if !s.stageReady(w) {
		return
	}
	u := UserFrom(r.Context())
	s.stageToken(w, stageRoom(u.Name), livekit.Participant{Identity: "user-" + u.ID, Name: u.Name, Role: livekit.Streamer})
}

// roomPattern is a stage room's name: a display name in lower case.
var roomPattern = regexp.MustCompile(`^[a-z0-9_]{3,25}$`)

// compositorToken gives the mixer (services/mixer) a token that joins a room
// unseen and subscribes to everyone in it, so it can mix the room into the
// stream's program feed (#66). It is on the internal API only. Every token has
// the same identity, so a restarted compositor replaces the one before it.
func (s *Service) compositorToken(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Room string `json:"room"`
	}
	if !decode(w, r, &req) || !s.stageReady(w) {
		return
	}
	if !roomPattern.MatchString(req.Room) {
		writeError(w, http.StatusBadRequest, "room needs 3 to 25 lower-case letters, digits or underscores")
		return
	}
	s.stageToken(w, req.Room, livekit.Participant{Identity: "compositor", Name: "mix", Role: livekit.Compositor})
}

// newStageInvite makes an invite link to the streamer's room. The body may set
// expires_in, in seconds.
func (s *Service) newStageInvite(w http.ResponseWriter, r *http.Request) {
	if !s.stageReady(w) {
		return
	}
	var req struct {
		ExpiresIn int64 `json:"expires_in"`
	}
	if !decode(w, r, &req) {
		return
	}
	ttl := defaultInviteTTL
	if req.ExpiresIn != 0 {
		ttl = time.Duration(req.ExpiresIn) * time.Second
		if ttl < minInviteTTL || ttl > maxInviteTTL {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("expires_in must be %d to %d seconds",
				int(minInviteTTL/time.Second), int(maxInviteTTL/time.Second)))
			return
		}
	}
	u := UserFrom(r.Context())
	token, hash := newToken()
	expires := time.Now().Add(ttl)
	if _, err := s.db.Exec(r.Context(), "INSERT INTO stage_invites (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
		hash, u.ID, expires); err != nil {
		s.internal(w, "make stage invite", err)
		return
	}
	log.Printf("auth: user %s made a stage invite for %s", u.ID, ttl)
	writeJSON(w, http.StatusCreated, map[string]any{
		"room":       stageRoom(u.Name),
		"invite_url": s.publicURL.String() + "/stage.html#invite=" + token,
		"expires_at": expires.UTC(),
	})
}

// revokeStageInvites stops every invite link the streamer has made.
func (s *Service) revokeStageInvites(w http.ResponseWriter, r *http.Request) {
	u := UserFrom(r.Context())
	if _, err := s.db.Exec(r.Context(), "DELETE FROM stage_invites WHERE user_id = $1", u.ID); err != nil {
		s.internal(w, "revoke stage invites", err)
		return
	}
	log.Printf("auth: user %s revoked their stage invites", u.ID)
	w.WriteHeader(http.StatusNoContent)
}

// joinStage gives a guest with a valid invite a token for the room it leads
// to. Guests need no account. The invite's owner must still be allowed to
// stream, as with stream keys.
func (s *Service) joinStage(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Invite string `json:"invite"`
		Name   string `json:"name"`
	}
	if !decode(w, r, &req) || !s.allowIP(w, r) || !s.stageReady(w) {
		return
	}
	if !namePattern.MatchString(req.Name) {
		writeError(w, http.StatusBadRequest, "name needs 3 to 25 letters, digits or underscores")
		return
	}
	var owner string
	err := s.db.QueryRow(r.Context(), `
		SELECT u.name FROM stage_invites i JOIN users u ON u.id = i.user_id
		WHERE i.token_hash = $1 AND i.expires_at > now() AND u.role IN ('streamer', 'admin')`,
		hashToken(req.Invite)).Scan(&owner)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusForbidden, "this invite is unknown, revoked or expired")
		return
	}
	if err != nil {
		s.internal(w, "check stage invite", err)
		return
	}
	// A new identity each time: two guests may pick the same name.
	identity := "guest-" + strings.ToLower(rand.Text()[:12])
	s.stageToken(w, stageRoom(owner), livekit.Participant{Identity: identity, Name: req.Name, Role: livekit.Guest})
}

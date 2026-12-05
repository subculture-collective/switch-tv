package auth

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/subculture-collective/switch-tv/control/internal/livekit"
)

// The front row: a few viewers of a stream watch its Stage room directly, as
// hidden subscribers, for the lowest delay. Everyone else stays on MoQ or
// LL-HLS. Seats are capped per room and held as leases: a player renews its
// seat every frontRowRenew, gives it back when it leaves, and loses it after
// frontRowLease without a renewal, as when its tab closes.
//
// Seats live in controld's memory, as viewer counts do (directory), so a
// restart frees them all; players whose renewals then fail leave the room.

const (
	// DefaultFrontRowSeats fits in deploy/stage's limit of 10 participants a
	// room with the streamer, the compositor and three guests.
	DefaultFrontRowSeats = 5
	// How many seats of one room one address may hold, so a single client
	// cannot fill the front row.
	frontRowSeatsPerIP = 2
	frontRowLease      = 30 * time.Second
	frontRowRenew      = 10 * time.Second
	// How long a list of live rooms is used before LiveKit is asked again.
	// Players ask every 5 s, so this bounds the calls to LiveKit, not them.
	liveRoomsFresh = 2 * time.Second
)

type seat struct {
	room    string
	ip      string
	expires time.Time
}

// frontRow holds the seats of every room, and which rooms are live.
type frontRow struct {
	mu    sync.Mutex
	seats map[string]seat   // by seat ID
	taken map[string]int    // by room
	held  map[[2]string]int // by room and address

	liveMu   sync.Mutex
	live     map[string]bool
	liveAt   time.Time
	liveRead func(context.Context) (map[string]bool, error)
}

func newFrontRow(cfg StageConfig) *frontRow {
	f := &frontRow{seats: map[string]seat{}, taken: map[string]int{}, held: map[[2]string]int{}}
	if cfg.APIKey == "" {
		f.liveRead = func(context.Context) (map[string]bool, error) { return nil, nil }
		return f
	}
	apiURL, _ := livekit.APIURL(cfg.URL) // StageConfig.check accepted the URL
	client := &http.Client{Timeout: 5 * time.Second}
	f.liveRead = func(ctx context.Context) (map[string]bool, error) {
		return livekit.LiveRooms(ctx, client, apiURL, cfg.APIKey, cfg.APISecret)
	}
	return f
}

// isLive reports whether someone publishes to room, from a list at most
// liveRoomsFresh old. When LiveKit cannot be reached no room is live.
func (f *frontRow) isLive(ctx context.Context, room string, now time.Time) bool {
	f.liveMu.Lock()
	defer f.liveMu.Unlock()
	if now.Sub(f.liveAt) >= liveRoomsFresh {
		live, err := f.liveRead(ctx)
		if err != nil {
			log.Printf("auth: front row: %v", err)
		}
		f.live, f.liveAt = live, now
	}
	return f.live[room]
}

// sweep frees expired seats. The caller holds f.mu.
func (f *frontRow) sweep(now time.Time) {
	for id, s := range f.seats {
		if !now.Before(s.expires) {
			f.drop(id, s)
		}
	}
}

// drop frees a seat. The caller holds f.mu.
func (f *frontRow) drop(id string, s seat) {
	delete(f.seats, id)
	if f.taken[s.room]--; f.taken[s.room] <= 0 {
		delete(f.taken, s.room)
	}
	key := [2]string{s.room, s.ip}
	if f.held[key]--; f.held[key] <= 0 {
		delete(f.held, key)
	}
}

// free returns how many of capacity seats in room are free.
func (f *frontRow) free(room string, capacity int, now time.Time) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sweep(now)
	return max(0, capacity-f.taken[room])
}

var (
	errFrontRowFull  = errors.New("the front row is full")
	errFrontRowSeats = fmt.Errorf("one address may hold %d front-row seats", frontRowSeatsPerIP)
)

// take gives the client at ip a seat in room. It fails when all capacity
// seats are taken, or ip already holds frontRowSeatsPerIP of them.
func (f *frontRow) take(room, ip string, capacity int, now time.Time) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sweep(now)
	if f.taken[room] >= capacity {
		return "", errFrontRowFull
	}
	key := [2]string{room, ip}
	if f.held[key] >= frontRowSeatsPerIP {
		return "", errFrontRowSeats
	}
	id := rand.Text()
	f.seats[id] = seat{room: room, ip: ip, expires: now.Add(frontRowLease)}
	f.taken[room]++
	f.held[key]++
	return id, nil
}

// renew extends a seat's lease; false when it has expired or never was.
func (f *frontRow) renew(id string, now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.seats[id]
	if !ok || !now.Before(s.expires) {
		return false
	}
	s.expires = now.Add(frontRowLease)
	f.seats[id] = s
	return true
}

// release gives a seat back.
func (f *frontRow) release(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.seats[id]; ok {
		f.drop(id, s)
	}
}

// frontRowRoom is the Stage room of a broadcast: its owner's, for the
// broadcast auth.Broadcast names after them, or of the stream a rendition
// path such as alice.hang/transcode.hang belongs to.
func frontRowRoom(broadcast string) (string, bool) {
	name, ok := strings.CutSuffix(strings.Split(broadcast, "/")[0], ".hang")
	if !ok || !namePattern.MatchString(name) {
		return "", false
	}
	return stageRoom(name), true
}

func (s *Service) frontRowRequest(w http.ResponseWriter, broadcast string) (string, bool) {
	if !s.stageReady(w) {
		return "", false
	}
	room, ok := frontRowRoom(broadcast)
	if !ok {
		writeError(w, http.StatusBadRequest, "broadcast: need a stream such as alice.hang")
	}
	return room, ok
}

// frontRowState tells a player whether the stream's room is live and how many
// seats are free, so it can offer the front row.
func (s *Service) frontRowState(w http.ResponseWriter, r *http.Request) {
	room, ok := s.frontRowRequest(w, r.URL.Query().Get("broadcast"))
	if !ok {
		return
	}
	now := time.Now()
	writeJSON(w, http.StatusOK, map[string]any{
		"live":  s.frontRow.isLive(r.Context(), room, now),
		"seats": s.cfg.Stage.FrontRowSeats,
		"free":  s.frontRow.free(room, s.cfg.Stage.FrontRowSeats, now),
	})
}

// takeFrontRowSeat gives a viewer a seat and a token that joins the room as a
// hidden subscriber. It needs no account.
func (s *Service) takeFrontRowSeat(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Broadcast string `json:"broadcast"`
	}
	if !decode(w, r, &req) || !s.allowIP(w, r) {
		return
	}
	room, ok := s.frontRowRequest(w, req.Broadcast)
	if !ok {
		return
	}
	now := time.Now()
	if !s.frontRow.isLive(r.Context(), room, now) {
		writeError(w, http.StatusNotFound, "this stream has no live stage")
		return
	}
	id, err := s.frontRow.take(room, s.clientIP(r), s.cfg.Stage.FrontRowSeats, now)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	expires := now.Add(stageTokenTTL)
	identity := "front-" + strings.ToLower(rand.Text()[:12])
	token, err := livekit.Sign(s.cfg.Stage.APIKey, s.cfg.Stage.APISecret, room,
		livekit.Participant{Identity: identity, Name: "front row", Role: livekit.FrontRow}, expires)
	if err != nil {
		s.frontRow.release(id)
		s.internal(w, "sign front row token", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"room":       room,
		"url":        s.cfg.Stage.URL,
		"token":      token,
		"identity":   identity,
		"expires_at": expires.UTC(),
		"seat":       id,
		"renew_in":   int(frontRowRenew / time.Second),
	})
}

func (s *Service) renewFrontRowSeat(w http.ResponseWriter, r *http.Request) {
	if !s.frontRow.renew(r.PathValue("seat"), time.Now()) {
		writeError(w, http.StatusNotFound, "this seat has expired")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) releaseFrontRowSeat(w http.ResponseWriter, r *http.Request) {
	s.frontRow.release(r.PathValue("seat"))
	w.WriteHeader(http.StatusNoContent)
}

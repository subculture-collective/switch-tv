package auth_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"

	"github.com/subculture-collective/switch-tv/control/auth"
)

// fakeLiveKit answers ListRooms with the rooms in live, each with a publisher.
func fakeLiveKit(t *testing.T, live []string) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/twirp/livekit.RoomService/ListRooms" {
			http.NotFound(w, r)
			return
		}
		claims := jwt.MapClaims{}
		_, err := jwt.ParseWithClaims(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), claims,
			func(*jwt.Token) (any, error) { return []byte(stageSecret), nil }, jwt.WithIssuer(stageKey))
		if video, _ := claims["video"].(map[string]any); err != nil || video["roomList"] != true {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var rooms []map[string]any
		for _, name := range live {
			rooms = append(rooms, map[string]any{"name": name, "num_participants": 2, "num_publishers": 1})
		}
		// A room nobody publishes to yet.
		rooms = append(rooms, map[string]any{"name": "quiet", "num_participants": 1, "num_publishers": 0})
		_ = json.NewEncoder(w).Encode(map[string]any{"rooms": rooms})
	}))
	t.Cleanup(server.Close)
	return "ws" + strings.TrimPrefix(server.URL, "http")
}

func TestFrontRow(t *testing.T) {
	url := fakeLiveKit(t, []string{"alice"})
	e := newEnv(t, func(cfg *auth.Config) {
		cfg.Stage = auth.StageConfig{URL: url, APIKey: stageKey, APISecret: []byte(stageSecret), FrontRowSeats: 2}
	})
	viewer := e.client(t)

	state := viewer.get("/api/stage/front-row?broadcast=alice.hang")
	expect(t, "state", state, http.StatusOK)
	if state.body["live"] != true || state.body["seats"] != 2.0 || state.body["free"] != 2.0 {
		t.Fatalf("state = %v", state.body)
	}
	quiet := viewer.get("/api/stage/front-row?broadcast=quiet.hang/transcode.hang")
	if quiet.body["live"] != false || quiet.body["free"] != 2.0 {
		t.Fatalf("a room nobody publishes to: %v", quiet.body)
	}
	expect(t, "bad broadcast", viewer.get("/api/stage/front-row?broadcast=alice"), http.StatusBadRequest)
	expect(t, "not live", viewer.post("/api/stage/front-row", map[string]string{"broadcast": "quiet.hang"}), http.StatusNotFound)

	// The rendition path of a stream leads to the same room.
	var seats []string
	for _, broadcast := range []string{"alice.hang", "alice.hang/transcode.hang"} {
		got := viewer.post("/api/stage/front-row", map[string]string{"broadcast": broadcast})
		expect(t, "take a seat", got, http.StatusCreated)
		if got.body["url"] != url {
			t.Fatalf("url = %v", got.body["url"])
		}
		got.body["url"] = stageURL // what joinClaims expects
		claims := joinClaims(t, got, "alice")
		video := claims["video"].(map[string]any)
		if video["canPublish"] != false || video["canPublishData"] != false || video["hidden"] != true || role(claims) != "front_row" {
			t.Fatalf("front row grant = %v, role %v", video, role(claims))
		}
		if got.body["renew_in"] != 10.0 {
			t.Fatalf("renew_in = %v", got.body["renew_in"])
		}
		seats = append(seats, got.body["seat"].(string))
	}
	if seats[0] == seats[1] {
		t.Fatal("two viewers got one seat")
	}
	full := viewer.post("/api/stage/front-row", map[string]string{"broadcast": "alice.hang"})
	expect(t, "over the cap", full, http.StatusConflict)
	if full.body["error"] != "the front row is full" {
		t.Fatalf("over the cap: %v", full.body)
	}
	if got := viewer.get("/api/stage/front-row?broadcast=alice.hang"); got.body["free"] != 0.0 {
		t.Fatalf("full: %v", got.body)
	}

	expect(t, "renew", viewer.post("/api/stage/front-row/"+seats[0], nil), http.StatusNoContent)
	expect(t, "renew an unknown seat", viewer.post("/api/stage/front-row/nope", nil), http.StatusNotFound)
	expect(t, "release", viewer.do(http.MethodDelete, "/api/stage/front-row/"+seats[0], nil), http.StatusNoContent)
	expect(t, "release twice", viewer.do(http.MethodDelete, "/api/stage/front-row/"+seats[0], nil), http.StatusNoContent)
	expect(t, "renew a released seat", viewer.post("/api/stage/front-row/"+seats[0], nil), http.StatusNotFound)
	expect(t, "the freed seat", viewer.post("/api/stage/front-row", map[string]string{"broadcast": "alice.hang"}), http.StatusCreated)
}

func TestFrontRowNotConfigured(t *testing.T) {
	e := newEnv(t)
	viewer := e.client(t)
	expect(t, "state", viewer.get("/api/stage/front-row?broadcast=alice.hang"), http.StatusServiceUnavailable)
	expect(t, "take", viewer.post("/api/stage/front-row", map[string]string{"broadcast": "alice.hang"}), http.StatusServiceUnavailable)
}

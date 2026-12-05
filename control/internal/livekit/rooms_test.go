package livekit

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"
)

func TestAPIURL(t *testing.T) {
	for in, want := range map[string]string{
		"ws://127.0.0.1:7880":       "http://127.0.0.1:7880",
		"wss://stage.example/rtc?x": "https://stage.example",
	} {
		if got, err := APIURL(in); err != nil || got != want {
			t.Errorf("APIURL(%q) = %q, %v", in, got, err)
		}
	}
	if _, err := APIURL("https://stage.example"); err == nil {
		t.Error("took an https URL")
	}
}

func TestLiveRooms(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims := jwt.MapClaims{}
		_, err := jwt.ParseWithClaims(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), claims,
			func(*jwt.Token) (any, error) { return secret, nil })
		video, _ := claims["video"].(map[string]any)
		if err != nil || video["roomList"] != true || claims["iss"] != "key" || r.URL.Path != "/twirp/livekit.RoomService/ListRooms" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		// As LiveKit 1.13 answers, cut short.
		_, _ = w.Write([]byte(`{"rooms":[{"sid":"RM_1", "name":"alice", "num_participants":3, "num_publishers":2},
			{"sid":"RM_2", "name":"bob", "num_participants":1, "num_publishers":0}]}`))
	}))
	defer server.Close()
	live, err := LiveRooms(t.Context(), server.Client(), server.URL, "key", secret)
	if err != nil || len(live) != 1 || !live["alice"] {
		t.Fatalf("live = %v, %v", live, err)
	}
	if _, err := LiveRooms(t.Context(), server.Client(), server.URL, "other", secret); err == nil {
		t.Fatal("no error for a refusal")
	}
}

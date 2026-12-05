package livekit

import (
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

var secret = []byte("0123456789abcdef0123456789abcdef")

func TestRoles(t *testing.T) {
	for _, c := range []struct {
		role            Role
		publish, hidden bool
		sources         int
	}{
		{Streamer, true, false, 4},
		{Guest, true, false, 2},
		{Compositor, false, true, 0},
		{FrontRow, false, true, 0},
	} {
		token, err := Sign("key", secret, "room", Participant{Identity: "id", Name: "n", Role: c.role}, time.Now().Add(time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		claims := jwt.MapClaims{}
		if _, err := jwt.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return secret, nil }); err != nil {
			t.Fatal(err)
		}
		video := claims["video"].(map[string]any)
		got, _ := video["canPublishSources"].([]any)
		if video["canPublish"] != c.publish || (video["hidden"] == true) != c.hidden || len(got) != c.sources ||
			video["canSubscribe"] != true || video["roomJoin"] != true {
			t.Errorf("%s: video = %v", c.role, video)
		}
	}
}

func TestRefuses(t *testing.T) {
	p := Participant{Identity: "id", Role: "director"}
	if _, err := Sign("key", secret, "room", p, time.Now()); err == nil {
		t.Error("signed for an unknown role")
	}
	p.Role = Guest
	if _, err := Sign("key", secret[:31], "room", p, time.Now()); err == nil {
		t.Error("signed with a short secret")
	}
}

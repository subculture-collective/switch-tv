package auth_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/subculture-collective/switch-tv/control/auth"
	"github.com/subculture-collective/switch-tv/control/internal/chattoken"
)

func TestChatToken(t *testing.T) {
	e := newEnv(t)
	c, user := e.as(t, "alice", auth.Moderator)
	// newEnv has no chat secret.
	expect(t, "token without a secret", c.get("/api/chat/token"), http.StatusServiceUnavailable)

	secret := []byte("a chat secret of at least 32 bytes")
	service, err := auth.New(e.db, auth.Config{PublicURL: "https://localhost", Mailer: e.mail, ChatTokenSecret: secret})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(service.Handler())
	t.Cleanup(server.Close)
	anonymous := e.client(t)
	c.base, anonymous.base = server.URL, server.URL
	expect(t, "token without a session", anonymous.get("/api/chat/token"), http.StatusUnauthorized)

	got := c.get("/api/chat/token")
	expect(t, "token", got, http.StatusOK)
	if got.body["name"] != "alice" {
		t.Fatalf("token reply = %v", got.body)
	}
	var claims struct {
		jwt.RegisteredClaims
		Meta chattoken.Identity `json:"meta"`
	}
	_, err = jwt.ParseWithClaims(got.body["token"].(string), &claims,
		func(*jwt.Token) (any, error) { return secret, nil }, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	if err != nil {
		t.Fatal(err)
	}
	want := chattoken.Identity{Name: "alice", Role: "moderator"}
	if claims.Subject != user["id"] || claims.Meta != want {
		t.Fatalf("claims = %+v, want user %v and %+v", claims, user["id"], want)
	}
	if left := time.Until(claims.ExpiresAt.Time); left <= 0 || left > chattoken.TTL {
		t.Fatalf("token lasts %v, want at most %v", left, chattoken.TTL)
	}

	if _, err := auth.New(e.db, auth.Config{PublicURL: "https://localhost", Mailer: e.mail, ChatTokenSecret: []byte("short")}); err == nil {
		t.Error("a short chat secret was accepted")
	}
}

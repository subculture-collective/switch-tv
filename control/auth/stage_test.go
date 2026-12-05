package auth_test

import (
	"bytes"
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/subculture-collective/switch-tv/control/auth"
)

const (
	stageKey    = "stagetest"
	stageSecret = "0123456789abcdef0123456789abcdef-stage-test"
	stageURL    = "ws://127.0.0.1:7880"
)

func withStage(cfg *auth.Config) {
	cfg.Stage = auth.StageConfig{URL: stageURL, APIKey: stageKey, APISecret: []byte(stageSecret)}
}

// joinClaims checks a stage join reply and returns its token's claims, verified
// with the LiveKit secret.
func joinClaims(t *testing.T, got reply, room string) jwt.MapClaims {
	t.Helper()
	if got.body["room"] != room || got.body["url"] != stageURL {
		t.Fatalf("join reply = %v", got.body)
	}
	token, _ := got.body["token"].(string)
	claims := jwt.MapClaims{}
	_, err := jwt.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return []byte(stageSecret), nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithIssuer(stageKey), jwt.WithExpirationRequired())
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	if _, err := jwt.Parse(token, func(*jwt.Token) (any, error) { return []byte("another secret of at least 32 bytes"), nil }); err == nil {
		t.Fatal("token verifies with another secret")
	}
	if claims["sub"] != got.body["identity"] {
		t.Fatalf("sub %v, identity %v", claims["sub"], got.body["identity"])
	}
	exp, _ := claims.GetExpirationTime()
	if left := time.Until(exp.Time); left < 9*time.Minute || left > 10*time.Minute {
		t.Fatalf("token lasts %v", left)
	}
	video, _ := claims["video"].(map[string]any)
	if video["room"] != room || video["roomJoin"] != true || video["canSubscribe"] != true {
		t.Fatalf("video grant = %v", video)
	}
	return claims
}

func sources(claims jwt.MapClaims) []string {
	var out []string
	for _, s := range claims["video"].(map[string]any)["canPublishSources"].([]any) {
		out = append(out, s.(string))
	}
	return out
}

func role(claims jwt.MapClaims) any {
	attrs, _ := claims["attributes"].(map[string]any)
	return attrs["role"]
}

var inviteLink = regexp.MustCompile(`^https://localhost/stage\.html#invite=([\w-]{43})$`)

func TestStage(t *testing.T) {
	e := newEnv(t, withStage)
	viewer, _ := e.signUp(t, "viewer")
	anon := e.client(t)
	expect(t, "viewer opens a stage", viewer.post("/api/stage/room", nil), http.StatusForbidden)
	expect(t, "viewer invites", viewer.post("/api/stage/invites", map[string]any{}), http.StatusForbidden)
	expect(t, "signed out invites", anon.post("/api/stage/invites", map[string]any{}), http.StatusUnauthorized)

	alice, user := e.as(t, "Alice", auth.Streamer)
	got := alice.post("/api/stage/room", nil)
	expect(t, "streamer opens their stage", got, http.StatusOK)
	claims := joinClaims(t, got, "alice")
	if claims["sub"] != "user-"+user["id"].(string) || claims["name"] != "Alice" || role(claims) != "streamer" ||
		!slices.Contains(sources(claims), "screen_share") {
		t.Fatalf("streamer claims = %v", claims)
	}

	got = alice.post("/api/stage/invites", map[string]any{})
	expect(t, "invite", got, http.StatusCreated)
	link, _ := got.body["invite_url"].(string)
	m := inviteLink.FindStringSubmatch(link)
	if m == nil || got.body["room"] != "alice" {
		t.Fatalf("invite reply = %v", got.body)
	}
	invite := m[1]
	if expires, _ := time.Parse(time.RFC3339, got.body["expires_at"].(string)); time.Until(expires) < 59*time.Minute || time.Until(expires) > time.Hour {
		t.Fatalf("invite expires at %v", expires)
	}
	var stored []byte
	if err := e.db.QueryRow(t.Context(), "SELECT token_hash FROM stage_invites").Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if sum := sha256.Sum256([]byte(invite)); !bytes.Equal(stored, sum[:]) {
		t.Fatal("the stored value is not the invite's SHA-256")
	}
	expect(t, "invite too short", alice.post("/api/stage/invites", map[string]any{"expires_in": 60}), http.StatusBadRequest)
	expect(t, "invite too long", alice.post("/api/stage/invites", map[string]any{"expires_in": 2 * 86400}), http.StatusBadRequest)
	expect(t, "invite for a day", alice.post("/api/stage/invites", map[string]any{"expires_in": 86400}), http.StatusCreated)

	// A guest needs no account, only the invite.
	join := func(invite, name string) reply {
		t.Helper()
		return e.client(t).post("/api/stage/join", map[string]string{"invite": invite, "name": name})
	}
	got = join(invite, "Bob")
	expect(t, "guest joins", got, http.StatusOK)
	claims = joinClaims(t, got, "alice")
	if !strings.HasPrefix(claims["sub"].(string), "guest-") || claims["name"] != "Bob" || role(claims) != "guest" ||
		!slices.Equal(sources(claims), []string{"camera", "microphone"}) {
		t.Fatalf("guest claims = %v", claims)
	}
	again := join(invite, "Bob")
	expect(t, "the link works again", again, http.StatusOK)
	if again.body["identity"] == got.body["identity"] {
		t.Fatal("two guests got the same identity")
	}

	expect(t, "no invite", join("", "Bob"), http.StatusForbidden)
	expect(t, "unknown invite", join(strings.Repeat("A", 43), "Bob"), http.StatusForbidden)
	expect(t, "bad name", join(invite, "<b>"), http.StatusBadRequest)
	expect(t, "not JSON", anon.do(http.MethodPost, "/api/stage/join", nil), http.StatusUnsupportedMediaType)

	// An expired invite.
	if _, err := e.db.Exec(t.Context(), "UPDATE stage_invites SET expires_at = now() - interval '1 second'"); err != nil {
		t.Fatal(err)
	}
	expect(t, "expired invite", join(invite, "Bob"), http.StatusForbidden)
	if err := e.service.PruneExpired(t.Context()); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := e.db.QueryRow(t.Context(), "SELECT count(*) FROM stage_invites").Scan(&left); err != nil || left != 0 {
		t.Fatalf("after pruning, %d invites (%v)", left, err)
	}

	// A streamer who loses the role loses their invites.
	got = alice.post("/api/stage/invites", map[string]any{})
	invite = inviteLink.FindStringSubmatch(got.body["invite_url"].(string))[1]
	if err := auth.SetRole(t.Context(), e.db, "Alice@example.com", auth.Viewer); err != nil {
		t.Fatal(err)
	}
	expect(t, "owner is no longer a streamer", join(invite, "Bob"), http.StatusForbidden)
	if err := auth.SetRole(t.Context(), e.db, "Alice@example.com", auth.Streamer); err != nil {
		t.Fatal(err)
	}
	expect(t, "owner is a streamer again", join(invite, "Bob"), http.StatusOK)

	// Revoking stops every link at once.
	expect(t, "revoke", alice.do(http.MethodDelete, "/api/stage/invites", nil), http.StatusNoContent)
	expect(t, "revoked invite", join(invite, "Bob"), http.StatusForbidden)

	// Another streamer's invite leads to their own room only.
	carol, _ := e.as(t, "Carol", auth.Admin)
	got = carol.post("/api/stage/invites", map[string]any{})
	got = join(inviteLink.FindStringSubmatch(got.body["invite_url"].(string))[1], "Bob")
	expect(t, "guest of an admin", got, http.StatusOK)
	joinClaims(t, got, "carol")
}

func TestStageNotConfigured(t *testing.T) {
	e := newEnv(t)
	alice, _ := e.as(t, "Alice", auth.Streamer)
	expect(t, "open", alice.post("/api/stage/room", nil), http.StatusServiceUnavailable)
	expect(t, "invite", alice.post("/api/stage/invites", map[string]any{}), http.StatusServiceUnavailable)
	expect(t, "join", e.client(t).post("/api/stage/join", map[string]string{"invite": "x", "name": "Bob"}), http.StatusServiceUnavailable)
}

func TestStageConfig(t *testing.T) {
	for _, c := range []auth.StageConfig{
		{URL: "https://stage.example", APIKey: stageKey, APISecret: []byte(stageSecret)},
		{URL: stageURL, APISecret: []byte(stageSecret)},
		{URL: stageURL, APIKey: stageKey, APISecret: []byte("short")},
	} {
		if _, err := auth.New(nil, auth.Config{PublicURL: "https://localhost", Mailer: &mailbox{}, Stage: c}); err == nil {
			t.Errorf("accepted %+v", c.URL)
		}
	}
}

func TestCompositorToken(t *testing.T) {
	e := newEnv(t, withStage)
	server := httptest.NewServer(e.service.InternalHandler())
	t.Cleanup(server.Close)
	internal := &client{t: t, http: server.Client(), base: server.URL}

	got := internal.post("/internal/stage/compositor", map[string]string{"room": "alice"})
	expect(t, "compositor token", got, http.StatusOK)
	claims := joinClaims(t, got, "alice")
	video := claims["video"].(map[string]any)
	if claims["sub"] != "compositor" || role(claims) != "compositor" || video["hidden"] != true || video["canPublish"] != false {
		t.Fatalf("compositor claims = %v", claims)
	}
	expect(t, "bad room", internal.post("/internal/stage/compositor", map[string]string{"room": "Alice"}), http.StatusBadRequest)
	expect(t, "no room", internal.post("/internal/stage/compositor", map[string]string{}), http.StatusBadRequest)
	// Not on the public API.
	expect(t, "public", e.client(t).post("/internal/stage/compositor", map[string]string{"room": "alice"}), http.StatusNotFound)
}

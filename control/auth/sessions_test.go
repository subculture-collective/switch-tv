package auth_test

import (
	"net/http"
	"testing"
)

func sessionList(t *testing.T, c *client) []any {
	t.Helper()
	got := c.get("/api/me/sessions")
	expect(t, "list sessions", got, http.StatusOK)
	return got.body["sessions"].([]any)
}

func TestSessionsListAndRevoke(t *testing.T) {
	e := newEnv(t)
	laptop, _ := e.signUp(t, "alice")
	phone := e.client(t)
	expect(t, "sign in", phone.do(http.MethodPost, "/api/auth/sign-in",
		map[string]string{"email": "alice@example.com", "password": password},
		"User-Agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"), http.StatusOK)

	list := sessionList(t, laptop)
	if len(list) != 2 {
		t.Fatalf("sessions = %v, want 2", list)
	}
	var currentID, otherID string
	for _, item := range list {
		s := item.(map[string]any)
		if s["current"] == true {
			currentID = s["id"].(string)
			continue
		}
		otherID = s["id"].(string)
		if s["device"] != "Safari on iOS" {
			t.Fatalf("device = %v, want Safari on iOS", s["device"])
		}
		for key := range s {
			switch key {
			case "id", "device", "created_at", "last_used_at", "current":
			default:
				t.Fatalf("unexpected field %q in %v", key, s)
			}
		}
	}
	if currentID == "" || otherID == "" {
		t.Fatalf("sessions = %v, want one current and one other", list)
	}

	// The current session is not revocable from the list; unknown ids are 404.
	expect(t, "revoke current", laptop.do(http.MethodDelete, "/api/me/sessions/"+currentID, nil), http.StatusConflict)
	expect(t, "revoke unknown", laptop.do(http.MethodDelete, "/api/me/sessions/not-an-id", nil), http.StatusNotFound)
	expect(t, "revoke random", laptop.do(http.MethodDelete, "/api/me/sessions/7d444840-9dc0-11d1-b245-5ffdce74fad2", nil), http.StatusNotFound)

	// Another account cannot end it.
	mallory, _ := e.signUp(t, "mallory")
	expect(t, "revoke other's", mallory.do(http.MethodDelete, "/api/me/sessions/"+otherID, nil), http.StatusNotFound)
	expect(t, "phone still in", phone.get("/api/me"), http.StatusOK)

	expect(t, "revoke other", laptop.do(http.MethodDelete, "/api/me/sessions/"+otherID, nil), http.StatusNoContent)
	expect(t, "phone out", phone.get("/api/me"), http.StatusUnauthorized)
	expect(t, "laptop in", laptop.get("/api/me"), http.StatusOK)
}

func TestSignOutOtherSessions(t *testing.T) {
	e := newEnv(t)
	a, _ := e.signUp(t, "alice")
	b, c := e.client(t), e.client(t)
	for _, cl := range []*client{b, c} {
		expect(t, "sign in", cl.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password}), http.StatusOK)
	}
	bob, _ := e.signUp(t, "bob")

	expect(t, "sign out others", a.do(http.MethodDelete, "/api/me/sessions", nil), http.StatusNoContent)
	expect(t, "a stays", a.get("/api/me"), http.StatusOK)
	expect(t, "b out", b.get("/api/me"), http.StatusUnauthorized)
	expect(t, "c out", c.get("/api/me"), http.StatusUnauthorized)
	expect(t, "bob untouched", bob.get("/api/me"), http.StatusOK)
	if n := len(sessionList(t, a)); n != 1 {
		t.Fatalf("sessions = %d, want 1", n)
	}
	expect(t, "signed out", e.client(t).do(http.MethodDelete, "/api/me/sessions", nil), http.StatusUnauthorized)
}

func TestSessionLastUsedIsThrottled(t *testing.T) {
	e := newEnv(t)
	c, _ := e.signUp(t, "alice")
	stamp := func() string {
		var s string
		if err := e.db.QueryRow(t.Context(), "SELECT last_used_at::text FROM sessions").Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	first := stamp()
	expect(t, "me", c.get("/api/me"), http.StatusOK)
	if got := stamp(); got != first {
		t.Fatalf("last_used_at changed within the granularity: %s to %s", first, got)
	}
	if _, err := e.db.Exec(t.Context(), "UPDATE sessions SET last_used_at = now() - interval '1 hour'"); err != nil {
		t.Fatal(err)
	}
	old := stamp()
	expect(t, "me", c.get("/api/me"), http.StatusOK)
	if got := stamp(); got == old {
		t.Fatal("a stale last_used_at was not refreshed")
	}
}

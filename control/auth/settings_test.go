package auth_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/subculture-collective/zaal/control/auth"
)

func TestChangeName(t *testing.T) {
	e := newEnv(t)
	alice, _ := e.signUp(t, "alice")
	e.signUp(t, "Bobby")
	anon := e.client(t)
	put := func(c *client, name string) reply {
		return c.do(http.MethodPut, "/api/me/name", map[string]string{"name": name})
	}

	expect(t, "signed out", put(anon, "newname"), http.StatusUnauthorized)
	expect(t, "bad characters", put(alice, "no spaces"), http.StatusBadRequest)
	expect(t, "too short", put(alice, "ab"), http.StatusBadRequest)
	expect(t, "taken, other case", put(alice, "bobby"), http.StatusConflict)

	got := put(alice, "Alicia")
	expect(t, "rename", got, http.StatusOK)
	if got.body["name"] != "Alicia" {
		t.Fatalf("renamed to %v", got.body["name"])
	}
	if me := alice.get("/api/me"); me.body["name"] != "Alicia" {
		t.Fatalf("me after rename: %v", me.body)
	}
	// Changing only the case of one's own name is not a clash.
	expect(t, "own name, other case", put(alice, "alicia"), http.StatusOK)
	// The old name is free again.
	other, _ := e.signUp(t, "zed")
	expect(t, "take old name", other.do(http.MethodPut, "/api/me/name", map[string]string{"name": "alice"}), http.StatusOK)
}

func TestChangeNameLimitsAndRoles(t *testing.T) {
	e := newEnv(t)
	c, _ := e.signUp(t, "carol")
	for i := range 3 {
		expect(t, fmt.Sprintf("rename %d", i+1), c.do(http.MethodPut, "/api/me/name", map[string]string{"name": fmt.Sprintf("carol_%d", i)}), http.StatusOK)
	}
	expect(t, "fourth rename", c.do(http.MethodPut, "/api/me/name", map[string]string{"name": "carol_x"}), http.StatusTooManyRequests)

	streamer, _ := e.as(t, "streamy", auth.Streamer)
	expect(t, "streamer rename", streamer.do(http.MethodPut, "/api/me/name", map[string]string{"name": "streamy2"}), http.StatusForbidden)
}

func TestChangePassword(t *testing.T) {
	e := newEnv(t)
	here, _ := e.signUp(t, "alice")
	there := e.client(t)
	expect(t, "second session", there.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password}), http.StatusOK)
	put := func(c *client, current, next string) reply {
		return c.do(http.MethodPut, "/api/me/password", map[string]string{"current_password": current, "password": next})
	}
	const next = "a new password, longer"

	expect(t, "signed out", put(e.client(t), password, next), http.StatusUnauthorized)
	expect(t, "wrong current password", put(here, "wrong horse battery", next), http.StatusForbidden)
	expect(t, "short new password", put(here, password, "short"), http.StatusBadRequest)
	expect(t, "nothing changed", there.get("/api/me"), http.StatusOK)

	expect(t, "change", put(here, password, next), http.StatusNoContent)
	expect(t, "this session stays", here.get("/api/me"), http.StatusOK)
	expect(t, "other session ends", there.get("/api/me"), http.StatusUnauthorized)
	c := e.client(t)
	expect(t, "old password", c.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password}), http.StatusUnauthorized)
	expect(t, "new password", c.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": next}), http.StatusOK)
}

func TestWrongCurrentPasswordIsRateLimited(t *testing.T) {
	e := newEnv(t)
	c, _ := e.signUp(t, "alice")
	for i := range 5 {
		expect(t, fmt.Sprintf("wrong %d", i+1), c.do(http.MethodPut, "/api/me/password",
			map[string]string{"current_password": "wrong horse battery", "password": "a new password, longer"}), http.StatusForbidden)
	}
	expect(t, "right password after five failures", c.do(http.MethodPut, "/api/me/password",
		map[string]string{"current_password": password, "password": "a new password, longer"}), http.StatusTooManyRequests)
}

func TestChangeEmail(t *testing.T) {
	e := newEnv(t)
	alice, _ := e.signUp(t, "alice")
	e.signUp(t, "bob")
	anon := e.client(t)
	request := func(c *client, email, pw string) reply {
		return c.post("/api/me/email", map[string]string{"email": email, "password": pw})
	}

	expect(t, "signed out", request(anon, "new@example.com", password), http.StatusUnauthorized)
	expect(t, "wrong password", request(alice, "new@example.com", "wrong horse battery"), http.StatusForbidden)
	expect(t, "not an address", request(alice, "nope", password), http.StatusBadRequest)

	before := e.mail.count()
	expect(t, "request", request(alice, "New@Example.com", password), http.StatusAccepted)
	if e.mail.count() != before+1 {
		t.Fatal("no email was sent")
	}
	msg := e.mail.last(t)
	if msg.To != "New@Example.com" {
		t.Fatalf("link sent to %q", msg.To)
	}
	link := token(t, msg, "email")

	// Nothing changes until the link is opened.
	if me := alice.get("/api/me"); me.body["email"] != "alice@example.com" {
		t.Fatalf("email before confirming: %v", me.body["email"])
	}
	expect(t, "old address still signs in", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password}), http.StatusOK)
	expect(t, "new address does not sign in yet", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "new@example.com", "password": password}), http.StatusUnauthorized)

	confirm := func(c *client, tok string) reply {
		return c.post("/api/me/email/confirm", map[string]string{"token": tok})
	}
	expect(t, "link while signed out", confirm(anon, link), http.StatusUnauthorized)
	bob := e.client(t)
	expect(t, "bob signs in", bob.post("/api/auth/sign-in", map[string]string{"email": "bob@example.com", "password": password}), http.StatusOK)
	expect(t, "another user's link", confirm(bob, link), http.StatusBadRequest)
	expect(t, "a verify link is not an email link", confirm(alice, "garbage"), http.StatusBadRequest)

	got := confirm(alice, link)
	expect(t, "confirm", got, http.StatusOK)
	if got.body["email"] != "New@Example.com" || got.body["email_verified"] != true {
		t.Fatalf("after confirming: %v", got.body)
	}
	expect(t, "link twice", confirm(alice, link), http.StatusBadRequest)
	expect(t, "new address signs in", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "new@example.com", "password": password}), http.StatusOK)
	expect(t, "old address is gone", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password}), http.StatusUnauthorized)
}

func TestChangeEmailDoesNotRevealAccounts(t *testing.T) {
	e := newEnv(t)
	alice, _ := e.signUp(t, "alice")
	e.signUp(t, "bob")

	free := alice.post("/api/me/email", map[string]string{"email": "free@example.com", "password": password})
	taken := alice.post("/api/me/email", map[string]string{"email": "bob@example.com", "password": password})
	own := alice.post("/api/me/email", map[string]string{"email": "alice@example.com", "password": password})
	for what, r := range map[string]reply{"free": free, "taken": taken, "own": own} {
		expect(t, what, r, http.StatusAccepted)
		if fmt.Sprint(r.body) != fmt.Sprint(free.body) {
			t.Fatalf("%s answer %v differs from %v", what, r.body, free.body)
		}
	}
}

func TestChangeEmailToAnAddressTakenMeanwhile(t *testing.T) {
	e := newEnv(t)
	alice, _ := e.signUp(t, "alice")
	expect(t, "request", alice.post("/api/me/email", map[string]string{"email": "late@example.com", "password": password}), http.StatusAccepted)
	link := token(t, e.mail.last(t), "email")

	// Someone else signs up with the address before the link is opened.
	e.signUp(t, "late")
	expect(t, "confirm", alice.post("/api/me/email/confirm", map[string]string{"token": link}), http.StatusBadRequest)
	if me := alice.get("/api/me"); me.body["email"] != "alice@example.com" {
		t.Fatalf("email changed to %v", me.body["email"])
	}
}

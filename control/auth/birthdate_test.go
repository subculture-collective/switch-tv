package auth_test

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestBirthDate(t *testing.T) {
	e := newEnv(t)
	c := e.client(t)
	signUp := func(body map[string]string) reply {
		body["email"], body["password"], body["name"] = "kid@example.com", password, "kid"
		return c.post("/api/auth/sign-up", body)
	}
	under := time.Now().UTC().AddDate(-13, 0, 1).Format(time.DateOnly)
	exact := time.Now().UTC().AddDate(-13, 0, 0).Format(time.DateOnly)

	expect(t, "no date", signUp(map[string]string{}), http.StatusBadRequest)
	expect(t, "not a date", signUp(map[string]string{"birth_date": "yesterday"}), http.StatusBadRequest)
	expect(t, "future date", signUp(map[string]string{"birth_date": "2999-01-01"}), http.StatusBadRequest)
	got := signUp(map[string]string{"birth_date": under})
	expect(t, "under 13", got, http.StatusBadRequest)
	if msg, _ := got.body["error"].(string); !strings.Contains(msg, "13 or older") {
		t.Fatalf("under-13 message = %q", msg)
	}
	var n int
	if err := e.db.QueryRow(t.Context(), "SELECT count(*) FROM users").Scan(&n); err != nil || n != 0 {
		t.Fatalf("accounts after refused sign-ups = %d, %v", n, err)
	}
	expect(t, "13 today", signUp(map[string]string{"birth_date": exact}), http.StatusAccepted)

	// The owner is told whether the date is set, never the date.
	got = c.post("/api/auth/verify-email", map[string]string{"token": token(t, e.mail.last(t), "verify")})
	expect(t, "verify", got, http.StatusOK)
	if got.body["needs_birth_date"] != false {
		t.Fatalf("needs_birth_date = %v", got.body["needs_birth_date"])
	}
	for k := range c.get("/api/me").body {
		if strings.Contains(k, "birth") && k != "needs_birth_date" {
			t.Fatalf("/api/me exposes %q", k)
		}
	}
	expect(t, "set twice", c.do(http.MethodPut, "/api/me/birth-date", map[string]string{"birth_date": "1990-05-05"}), http.StatusConflict)
}

func TestExistingAccountGivesBirthDateOnce(t *testing.T) {
	e := newEnv(t)
	c, _ := e.signUp(t, "old")
	if _, err := e.db.Exec(t.Context(), "UPDATE users SET birth_date = NULL"); err != nil {
		t.Fatal(err)
	}
	if got := c.get("/api/me"); got.body["needs_birth_date"] != true {
		t.Fatalf("needs_birth_date = %v", got.body["needs_birth_date"])
	}
	expect(t, "anonymous", e.client(t).do(http.MethodPut, "/api/me/birth-date", map[string]string{"birth_date": "1990-05-05"}), http.StatusUnauthorized)
	expect(t, "under 13", c.do(http.MethodPut, "/api/me/birth-date", map[string]string{"birth_date": time.Now().UTC().Format(time.DateOnly)}), http.StatusBadRequest)
	got := c.do(http.MethodPut, "/api/me/birth-date", map[string]string{"birth_date": "1990-05-05"})
	expect(t, "set", got, http.StatusOK)
	if got.body["needs_birth_date"] != false {
		t.Fatalf("needs_birth_date after = %v", got.body["needs_birth_date"])
	}
	expect(t, "again", c.do(http.MethodPut, "/api/me/birth-date", map[string]string{"birth_date": "1991-05-05"}), http.StatusConflict)
}

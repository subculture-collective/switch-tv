package auth_test

import (
	"bytes"
	"encoding/base32"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/subculture-collective/zaal/control/auth"
)

var twoFactorKey = bytes.Repeat([]byte{0x42}, auth.TwoFactorKeyBytes)

func withTwoFactorKey(cfg *auth.Config) { cfg.TwoFactorKey = twoFactorKey }

// authenticator is the user's app: it holds the secret from the QR code.
type authenticator struct{ secret []byte }

// code returns the code for the current time step plus offset steps.
func (a authenticator) code(offset int64) string {
	return auth.TOTPCode(a.secret, time.Now().Unix()/30+offset, 6)
}

// enrol turns on two-factor for a signed-in client and returns its app and
// backup codes. The confirming code uses the current time step, so the next
// code to sign in with is app.code(1).
func enrol(t *testing.T, c *client) (authenticator, []string) {
	t.Helper()
	got := c.post("/api/me/two-factor/setup", map[string]string{"password": password})
	expect(t, "set up two-factor", got, http.StatusOK)
	uri, _ := got.body["uri"].(string)
	qr, _ := got.body["qr"].(string)
	secretText, _ := got.body["secret"].(string)
	if !strings.HasPrefix(uri, "otpauth://totp/Zaal:") || !strings.Contains(uri, "secret="+secretText) || !strings.HasPrefix(qr, "data:image/png;base64,") {
		t.Fatalf("setup = %v", got.body)
	}
	secret, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(secretText)
	if err != nil || len(secret) != 20 {
		t.Fatalf("secret %q: %v", secretText, err)
	}
	app := authenticator{secret: secret}
	got = c.post("/api/me/two-factor/confirm", map[string]string{"code": app.code(0)})
	expect(t, "confirm two-factor", got, http.StatusOK)
	list, _ := got.body["backup_codes"].([]any)
	codes := make([]string, len(list))
	for i, v := range list {
		codes[i], _ = v.(string)
	}
	if len(codes) != 10 {
		t.Fatalf("backup codes = %v", got.body)
	}
	return app, codes
}

// passwordStep signs in with the password and returns the two-factor challenge.
func passwordStep(t *testing.T, c *client, login string) string {
	t.Helper()
	got := c.post("/api/auth/sign-in", map[string]string{"email": login, "password": password})
	expect(t, "password step", got, http.StatusAccepted)
	if got.body["two_factor_required"] != true || got.header.Get("Set-Cookie") != "" {
		t.Fatalf("password step = %v, Set-Cookie %q", got.body, got.header.Get("Set-Cookie"))
	}
	challenge, _ := got.body["challenge"].(string)
	if challenge == "" {
		t.Fatal("no challenge")
	}
	return challenge
}

func secondStep(c *client, challenge, code string) reply {
	c.t.Helper()
	return c.post("/api/auth/sign-in/two-factor", map[string]string{"challenge": challenge, "code": code})
}

func TestTwoFactorEnrolAndSignIn(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	other := e.client(t)
	expect(t, "second session", other.post("/api/auth/sign-in", map[string]string{"email": "alice", "password": password}), http.StatusOK)

	status := alice.get("/api/me/two-factor")
	expect(t, "status", status, http.StatusOK)
	if status.body["available"] != true || status.body["enabled"] != false {
		t.Fatalf("status before = %v", status.body)
	}
	expect(t, "setup, wrong password", alice.post("/api/me/two-factor/setup", map[string]string{"password": "wrong horse battery"}), http.StatusForbidden)

	// A pending secret does not guard sign-in, and a wrong code does not turn it on.
	expect(t, "setup", alice.post("/api/me/two-factor/setup", map[string]string{"password": password}), http.StatusOK)
	expect(t, "confirm, wrong code", alice.post("/api/me/two-factor/confirm", map[string]string{"code": "000000"}), http.StatusForbidden)
	expect(t, "sign in while pending", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "alice", "password": password}), http.StatusOK)

	app, _ := enrol(t, alice)
	status = alice.get("/api/me/two-factor")
	if status.body["enabled"] != true || status.body["backup_codes_left"] != float64(10) {
		t.Fatalf("status after = %v", status.body)
	}
	expect(t, "this session stays", alice.get("/api/me"), http.StatusOK)
	expect(t, "other sessions end", other.get("/api/me"), http.StatusUnauthorized)
	expect(t, "setup again", alice.post("/api/me/two-factor/setup", map[string]string{"password": password}), http.StatusConflict)

	// Wrong passwords and unknown accounts answer as before, without a challenge.
	c := e.client(t)
	wrong := c.post("/api/auth/sign-in", map[string]string{"email": "alice", "password": "wrong horse battery"})
	unknown := c.post("/api/auth/sign-in", map[string]string{"email": "nobody", "password": password})
	expect(t, "wrong password", wrong, http.StatusUnauthorized)
	expect(t, "unknown account", unknown, http.StatusUnauthorized)
	if fmt.Sprint(wrong.body) != fmt.Sprint(unknown.body) {
		t.Fatalf("answers differ: %v and %v", wrong.body, unknown.body)
	}

	challenge := passwordStep(t, c, "alice@example.com")
	expect(t, "challenge is not a session", c.get("/api/me"), http.StatusUnauthorized)
	expect(t, "wrong code", secondStep(c, challenge, "000000"), http.StatusUnauthorized)
	expect(t, "unknown challenge", secondStep(c, "not-a-challenge", app.code(1)), http.StatusBadRequest)
	got := secondStep(c, challenge, app.code(1))
	expect(t, "right code", got, http.StatusOK)
	sessionCookie(t, got.header)
	expect(t, "me", c.get("/api/me"), http.StatusOK)
	expect(t, "challenge twice", secondStep(c, challenge, app.code(1)), http.StatusBadRequest)
}

func TestTwoFactorCodeReplay(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	app, _ := enrol(t, alice)
	next, previous := app.code(1), app.code(0)
	c := e.client(t)
	expect(t, "sign in", secondStep(c, passwordStep(t, c, "alice"), next), http.StatusOK)

	// The same code does not work twice, even within its time step, nor does an older one.
	d := e.client(t)
	challenge := passwordStep(t, d, "alice")
	expect(t, "replayed code", secondStep(d, challenge, next), http.StatusUnauthorized)
	expect(t, "older code", secondStep(d, challenge, previous), http.StatusUnauthorized)
	expect(t, "replay is no session", d.get("/api/me"), http.StatusUnauthorized)
}

func TestTwoFactorBackupCodeOnce(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	_, codes := enrol(t, alice)

	// A backup code works in any case and grouping, and only once.
	c := e.client(t)
	expect(t, "backup code", secondStep(c, passwordStep(t, c, "alice"), strings.ToUpper(strings.ReplaceAll(codes[0], "-", " "))), http.StatusOK)
	d := e.client(t)
	expect(t, "backup code twice", secondStep(d, passwordStep(t, d, "alice"), codes[0]), http.StatusUnauthorized)
	if left := alice.get("/api/me/two-factor").body["backup_codes_left"]; left != float64(9) {
		t.Fatalf("backup codes left = %v", left)
	}
}

func TestTwoFactorAttemptLimits(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	app, _ := enrol(t, alice)
	c := e.client(t)

	// A challenge takes three wrong codes, then the password is needed again.
	challenge := passwordStep(t, c, "alice")
	for i := range 3 {
		expect(t, fmt.Sprintf("wrong code %d", i+1), secondStep(c, challenge, "000000"), http.StatusUnauthorized)
	}
	expect(t, "challenge gone", secondStep(c, challenge, app.code(1)), http.StatusBadRequest)

	// The account also has a limit across challenges: five codes (the confirming
	// one included), then one every two minutes.
	challenge = passwordStep(t, c, "alice")
	expect(t, "fifth code", secondStep(c, challenge, "000000"), http.StatusUnauthorized)
	got := secondStep(c, challenge, app.code(1))
	expect(t, "rate limited", got, http.StatusTooManyRequests)
	if got.header.Get("Retry-After") == "" {
		t.Fatal("no Retry-After")
	}
}

func TestTwoFactorNewBackupCodes(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	_, codes := enrol(t, alice)

	expect(t, "wrong code", alice.post("/api/me/two-factor/backup-codes", map[string]string{"code": "000000"}), http.StatusForbidden)
	got := alice.post("/api/me/two-factor/backup-codes", map[string]string{"code": codes[1]})
	expect(t, "new codes", got, http.StatusOK)
	fresh, _ := got.body["backup_codes"].([]any)
	if len(fresh) != 10 {
		t.Fatalf("new codes = %v", got.body)
	}
	expect(t, "old backup code", alice.post("/api/me/two-factor/backup-codes", map[string]string{"code": codes[2]}), http.StatusForbidden)
	newCode, _ := fresh[0].(string)
	expect(t, "new backup code", alice.post("/api/me/two-factor/backup-codes", map[string]string{"code": newCode}), http.StatusOK)
}

func TestTwoFactorDisable(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	app, codes := enrol(t, alice)

	disable := func(pw, code string) reply {
		return alice.post("/api/me/two-factor/disable", map[string]string{"password": pw, "code": code})
	}
	expect(t, "wrong password", disable("wrong horse battery", app.code(1)), http.StatusForbidden)
	expect(t, "no code", disable(password, ""), http.StatusForbidden)
	expect(t, "still on", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "alice", "password": password}), http.StatusAccepted)
	expect(t, "disable", disable(password, app.code(1)), http.StatusNoContent)
	if on := alice.get("/api/me/two-factor").body["enabled"]; on != false {
		t.Fatalf("enabled after disable = %v", on)
	}
	expect(t, "sign in without a code", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "alice", "password": password}), http.StatusOK)
	expect(t, "backup code after disable", alice.post("/api/me/two-factor/backup-codes", map[string]string{"code": codes[0]}), http.StatusForbidden)
}

func TestPasswordResetKeepsTwoFactor(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	app, _ := enrol(t, alice)
	c := e.client(t)
	// A challenge won with the old password does not survive the reset.
	stale := passwordStep(t, e.client(t), "alice")

	expect(t, "reset", c.post("/api/auth/password-reset", map[string]string{"email": "alice@example.com"}), http.StatusAccepted)
	got := c.post("/api/auth/password-reset/confirm", map[string]string{"token": token(t, e.mail.last(t), "reset"), "password": "a new password, longer"})
	expect(t, "confirm reset", got, http.StatusAccepted)
	if got.body["two_factor_required"] != true || got.header.Get("Set-Cookie") != "" {
		t.Fatalf("reset answer = %v", got.body)
	}
	expect(t, "no session after reset", c.get("/api/me"), http.StatusUnauthorized)
	expect(t, "other sessions end", alice.get("/api/me"), http.StatusUnauthorized)
	expect(t, "stale challenge", secondStep(e.client(t), stale, app.code(1)), http.StatusBadRequest)
	challenge, _ := got.body["challenge"].(string)
	expect(t, "code after reset", secondStep(c, challenge, app.code(1)), http.StatusOK)
	if on := c.get("/api/me/two-factor").body["enabled"]; on != true {
		t.Fatalf("two-factor after reset = %v", on)
	}
}

func TestTwoFactorWithoutKey(t *testing.T) {
	e := newEnv(t)
	alice, _ := e.signUp(t, "alice")
	if got := alice.get("/api/me/two-factor"); got.body["available"] != false {
		t.Fatalf("status = %v", got.body)
	}
	expect(t, "setup without a key", alice.post("/api/me/two-factor/setup", map[string]string{"password": password}), http.StatusServiceUnavailable)

	// An account enrolled under a key that is later removed still needs a code;
	// only backup codes can be checked.
	f := newEnv(t, withTwoFactorKey)
	bob, _ := f.signUp(t, "bob")
	_, codes := enrol(t, bob)
	noKey, err := auth.New(f.db, auth.Config{PublicURL: "https://localhost", Mailer: f.mail})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(noKey.Handler())
	t.Cleanup(server.Close)
	jar, _ := cookiejar.New(nil)
	httpClient := server.Client()
	httpClient.Jar = jar
	c := &client{t: t, http: httpClient, base: server.URL}

	challenge := passwordStep(t, c, "bob")
	expect(t, "authenticator code without a key", secondStep(c, challenge, "123456"), http.StatusServiceUnavailable)
	expect(t, "backup code without a key", secondStep(c, challenge, codes[0]), http.StatusOK)

	if _, err := auth.New(f.db, auth.Config{PublicURL: "https://localhost", Mailer: f.mail, TwoFactorKey: []byte("short")}); err == nil {
		t.Fatal("a short key was accepted")
	}
}

func TestDisableTwoFactorCommand(t *testing.T) {
	e := newEnv(t, withTwoFactorKey)
	alice, _ := e.signUp(t, "alice")
	enrol(t, alice)
	if err := auth.DisableTwoFactor(t.Context(), e.db, "nobody@example.com"); err == nil {
		t.Fatal("no error for an unknown address")
	}
	if err := auth.DisableTwoFactor(t.Context(), e.db, "ALICE@example.com"); err != nil {
		t.Fatal(err)
	}
	expect(t, "sign in", e.client(t).post("/api/auth/sign-in", map[string]string{"email": "alice", "password": password}), http.StatusOK)
}

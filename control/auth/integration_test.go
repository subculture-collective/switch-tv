package auth_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/internal/pgtest"
)

// The tests share one Postgres. Each gets its own database, cloned from a
// migrated template.
var (
	postgresURL string
	databases   atomic.Int32
)

const template = "auth_template"

// TestMain starts Postgres on a free port, or on AUTH_TEST_DB_PORT if set.
func TestMain(m *testing.M) {
	os.Exit(run(m))
}

func run(m *testing.M) int {
	port, err := dbPort()
	if err != nil {
		log.Print(err)
		return 1
	}
	db, err := pgtest.Start(port, "")
	if err != nil {
		log.Printf("%v\nThe first run downloads Postgres from Maven Central.", err)
		return 1
	}
	defer func() { _ = db.Stop() }()
	postgresURL = db.URL

	ctx := context.Background()
	admin, err := pgxpool.New(ctx, postgresURL)
	if err == nil {
		_, err = admin.Exec(ctx, "CREATE DATABASE "+template)
		admin.Close()
	}
	if err == nil {
		var pool *pgxpool.Pool
		if pool, err = pgxpool.New(ctx, databaseURL(template)); err == nil {
			err = auth.Migrate(ctx, pool)
			pool.Close()
		}
	}
	if err != nil {
		log.Print(err)
		return 1
	}
	return m.Run()
}

func dbPort() (uint32, error) {
	if value := os.Getenv("AUTH_TEST_DB_PORT"); value != "" {
		port, err := strconv.ParseUint(value, 10, 16)
		return uint32(port), err
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer func() { _ = l.Close() }()
	return uint32(l.Addr().(*net.TCPAddr).Port), nil
}

func databaseURL(name string) string {
	return strings.Replace(postgresURL, "/postgres?", "/"+name+"?", 1)
}

// env is one test's control plane: its own database, a mailbox and a TLS server,
// since browsers and Go's cookie jar send Secure cookies only over HTTPS.
type env struct {
	db      *pgxpool.Pool
	mail    *mailbox
	server  *httptest.Server
	service *auth.Service
}

func newEnv(t *testing.T, configure ...func(*auth.Config)) *env {
	t.Helper()
	ctx := t.Context()
	name := fmt.Sprintf("test_%d", databases.Add(1))
	admin, err := pgxpool.New(ctx, postgresURL)
	if err != nil {
		t.Fatal(err)
	}
	_, err = admin.Exec(ctx, "CREATE DATABASE "+name+" TEMPLATE "+template)
	admin.Close()
	if err != nil {
		t.Fatal(err)
	}
	db, err := pgxpool.New(context.Background(), databaseURL(name))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)

	mail := &mailbox{}
	cfg := auth.Config{PublicURL: "https://localhost", Mailer: mail}
	for _, f := range configure {
		f(&cfg)
	}
	service, err := auth.New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(service.Handler())
	t.Cleanup(server.Close)
	return &env{db: db, mail: mail, server: server, service: service}
}

// mailbox keeps sent messages instead of sending them.
type mailbox struct {
	mu   sync.Mutex
	sent []auth.Message
}

func (m *mailbox) Send(_ context.Context, msg auth.Message) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sent = append(m.sent, msg)
	return nil
}

func (m *mailbox) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sent)
}

// last returns the newest message.
func (m *mailbox) last(t *testing.T) auth.Message {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.sent) == 0 {
		t.Fatal("no email was sent")
	}
	return m.sent[len(m.sent)-1]
}

var linkPattern = regexp.MustCompile(`https://localhost/account\.html#(verify|reset|email)=([A-Za-z0-9_-]{43})\b`)

// token returns the token in an emailed link for purpose.
func token(t *testing.T, msg auth.Message, purpose string) string {
	t.Helper()
	m := linkPattern.FindStringSubmatch(msg.Text)
	if m == nil || m[1] != purpose {
		t.Fatalf("email %q has no %s link:\n%s", msg.Subject, purpose, msg.Text)
	}
	return m[2]
}

// client is one browser: it keeps its own cookies.
type client struct {
	t    *testing.T
	http *http.Client
	base string
}

func (e *env) client(t *testing.T) *client {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	c := *e.server.Client()
	c.Jar = jar
	return &client{t: t, http: &c, base: e.server.URL}
}

type reply struct {
	status int
	header http.Header
	body   map[string]any
}

func (c *client) do(method, path string, body any, headers ...string) reply {
	c.t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			c.t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(c.t.Context(), method, c.base+path, reader)
	if err != nil {
		c.t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	resp, err := c.http.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	r := reply{status: resp.StatusCode, header: resp.Header}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	if len(data) > 0 {
		_ = json.Unmarshal(data, &r.body)
	}
	return r
}

func (c *client) post(path string, body any) reply {
	c.t.Helper()
	return c.do(http.MethodPost, path, body)
}

func (c *client) get(path string) reply {
	c.t.Helper()
	return c.do(http.MethodGet, path, nil)
}

func expect(t *testing.T, what string, got reply, status int) {
	t.Helper()
	if got.status != status {
		t.Fatalf("%s: status %d %v, want %d", what, got.status, got.body, status)
	}
}

const password = "correct horse battery"

// signUp creates a verified account and returns a client signed in to it.
func (e *env) signUp(t *testing.T, name string) (*client, map[string]any) {
	t.Helper()
	c := e.client(t)
	email := name + "@example.com"
	expect(t, "sign up", c.post("/api/auth/sign-up", map[string]string{"email": email, "password": password, "name": name, "birth_date": "2000-01-31"}), http.StatusAccepted)
	got := c.post("/api/auth/verify-email", map[string]string{"token": token(t, e.mail.last(t), "verify")})
	expect(t, "verify email", got, http.StatusOK)
	return c, got.body
}

// as returns a signed-in client whose account has the role.
func (e *env) as(t *testing.T, name string, role auth.Role) (*client, map[string]any) {
	t.Helper()
	c, user := e.signUp(t, name)
	if err := auth.SetRole(t.Context(), e.db, name+"@example.com", role); err != nil {
		t.Fatal(err)
	}
	return c, user
}

func TestSignUpVerifySignInSignOut(t *testing.T) {
	e := newEnv(t)
	c := e.client(t)
	signUp := map[string]string{"email": "Alice@Example.com", "password": password, "name": "alice", "birth_date": "2000-01-31"}

	got := c.post("/api/auth/sign-up", signUp)
	expect(t, "sign up", got, http.StatusAccepted)
	if got.header.Get("Set-Cookie") != "" {
		t.Fatal("sign-up signed in before the address was confirmed")
	}
	first := token(t, e.mail.last(t), "verify")
	if to := e.mail.last(t).To; to != "Alice@Example.com" {
		t.Fatalf("verification sent to %q", to)
	}

	// Before confirming, the right password gets a new link instead of a session.
	got = c.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password})
	expect(t, "sign in before verifying", got, http.StatusForbidden)
	second := token(t, e.mail.last(t), "verify")
	// The same by name: the link goes to the account's address, which the answer does not name.
	got = c.post("/api/auth/sign-in", map[string]string{"email": "ALICE", "password": password})
	expect(t, "sign in by name before verifying", got, http.StatusForbidden)
	if strings.Contains(fmt.Sprint(got.body), "example.com") {
		t.Fatalf("answer names the address: %v", got.body)
	}
	if to := e.mail.last(t).To; to != "Alice@Example.com" {
		t.Fatalf("new link sent to %q", to)
	}
	expect(t, "superseded link", c.post("/api/auth/verify-email", map[string]string{"token": second}), http.StatusBadRequest)
	second = token(t, e.mail.last(t), "verify")
	expect(t, "superseded link", c.post("/api/auth/verify-email", map[string]string{"token": first}), http.StatusBadRequest)

	got = c.post("/api/auth/verify-email", map[string]string{"token": second})
	expect(t, "verify email", got, http.StatusOK)
	if got.body["email_verified"] != true || got.body["role"] != "viewer" || got.body["name"] != "alice" {
		t.Fatalf("verified user = %v", got.body)
	}
	expect(t, "verify link twice", c.post("/api/auth/verify-email", map[string]string{"token": second}), http.StatusBadRequest)
	cookie := sessionCookie(t, got.header)
	if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteLaxMode || cookie.Path != "/" ||
		cookie.MaxAge != int(auth.DefaultSessionTTL/time.Second) {
		t.Fatalf("session cookie %s: want HttpOnly, Secure, SameSite=Lax, Path=/ and Max-Age of the session", cookie)
	}

	expect(t, "me", c.get("/api/me"), http.StatusOK)
	expect(t, "sign out", c.post("/api/auth/sign-out", nil), http.StatusNoContent)
	expect(t, "me after signing out", c.get("/api/me"), http.StatusUnauthorized)
	// The session is gone on the server, not just from this browser.
	other := e.client(t)
	expect(t, "old session cookie", other.do(http.MethodGet, "/api/me", nil, "Cookie", auth.CookieName+"="+cookie.Value), http.StatusUnauthorized)

	expect(t, "wrong password", c.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": "wrong horse battery"}), http.StatusUnauthorized)
	unknown := c.post("/api/auth/sign-in", map[string]string{"email": "nobody@example.com", "password": password})
	expect(t, "unknown email", unknown, http.StatusUnauthorized)
	byName := c.post("/api/auth/sign-in", map[string]string{"email": "nobody", "password": password})
	expect(t, "unknown name", byName, http.StatusUnauthorized)
	if fmt.Sprint(byName.body) != fmt.Sprint(unknown.body) {
		t.Fatalf("unknown name answers %v, unknown email %v", byName.body, unknown.body)
	}
	expect(t, "wrong password by name", c.post("/api/auth/sign-in", map[string]string{"email": "alice", "password": "wrong horse battery"}), http.StatusUnauthorized)
	got = c.post("/api/auth/sign-in", map[string]string{"email": " Alice ", "password": password})
	expect(t, "sign in by name", got, http.StatusOK)
	got = c.post("/api/auth/sign-in", map[string]string{"email": " ALICE@example.com ", "password": password})
	expect(t, "sign in", got, http.StatusOK)
	if got.body["email"] != "Alice@Example.com" {
		t.Fatalf("signed in as %v", got.body)
	}
	expect(t, "me after signing in", c.get("/api/me"), http.StatusOK)

	var hash string
	if err := e.db.QueryRow(t.Context(), "SELECT password_hash FROM users").Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$argon2id$v=19$m=65536,t=3,p=4$") || strings.Contains(hash, password) {
		t.Fatalf("stored password hash %q is not argon2id", hash)
	}
}

func sessionCookie(t *testing.T, header http.Header) *http.Cookie {
	t.Helper()
	for _, cookie := range (&http.Response{Header: header}).Cookies() {
		if cookie.Name == auth.CookieName {
			return cookie
		}
	}
	t.Fatalf("no %s cookie in %v", auth.CookieName, header.Values("Set-Cookie"))
	return nil
}

func TestSessionsExpire(t *testing.T) {
	e := newEnv(t)
	c, _ := e.signUp(t, "alice")
	expect(t, "me", c.get("/api/me"), http.StatusOK)
	if _, err := e.db.Exec(t.Context(), "UPDATE sessions SET expires_at = now() - interval '1 second'"); err != nil {
		t.Fatal(err)
	}
	expect(t, "me after the session expired", c.get("/api/me"), http.StatusUnauthorized)

	if err := e.service.PruneExpired(t.Context()); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := e.db.QueryRow(t.Context(), "SELECT count(*) FROM sessions").Scan(&left); err != nil || left != 0 {
		t.Fatalf("sessions left after pruning = %d, %v", left, err)
	}
}

func TestSignUpDoesNotRevealAccounts(t *testing.T) {
	e := newEnv(t)
	e.signUp(t, "alice")
	c := e.client(t)

	// An address that has an account gets the same answer, and its owner an email without a link.
	before := e.mail.count()
	got := c.post("/api/auth/sign-up", map[string]string{"email": "alice@example.com", "password": "another password", "name": "mallory", "birth_date": "2000-01-31"})
	expect(t, "sign up with a used address", got, http.StatusAccepted)
	notice := e.mail.last(t)
	if e.mail.count() != before+1 || notice.To != "alice@example.com" || linkPattern.MatchString(notice.Text) {
		t.Fatalf("notice = %+v", notice)
	}

	expect(t, "taken name", c.post("/api/auth/sign-up", map[string]string{"email": "bob@example.com", "password": password, "name": "ALICE", "birth_date": "2000-01-31"}), http.StatusConflict)
	expect(t, "short password", c.post("/api/auth/sign-up", map[string]string{"email": "bob@example.com", "password": "short", "name": "bob", "birth_date": "2000-01-31"}), http.StatusBadRequest)
	expect(t, "bad address", c.post("/api/auth/sign-up", map[string]string{"email": "Bob <bob@example.com>", "password": password, "name": "bob", "birth_date": "2000-01-31"}), http.StatusBadRequest)
	expect(t, "bad name", c.post("/api/auth/sign-up", map[string]string{"email": "bob@example.com", "password": password, "name": "b o b", "birth_date": "2000-01-31"}), http.StatusBadRequest)
}

func TestPasswordReset(t *testing.T) {
	e := newEnv(t)
	old, _ := e.signUp(t, "alice")
	c := e.client(t)

	before := e.mail.count()
	expect(t, "reset unknown address", c.post("/api/auth/password-reset", map[string]string{"email": "nobody@example.com"}), http.StatusAccepted)
	if e.mail.count() != before {
		t.Fatal("a reset link went to an address without an account")
	}
	expect(t, "reset", c.post("/api/auth/password-reset", map[string]string{"email": "alice@example.com"}), http.StatusAccepted)
	link := token(t, e.mail.last(t), "reset")

	const newPassword = "a new password, longer"
	expect(t, "short new password", c.post("/api/auth/password-reset/confirm", map[string]string{"token": link, "password": "short"}), http.StatusBadRequest)
	expect(t, "verify link used to reset", c.post("/api/auth/verify-email", map[string]string{"token": link}), http.StatusBadRequest)
	expect(t, "confirm reset", c.post("/api/auth/password-reset/confirm", map[string]string{"token": link, "password": newPassword}), http.StatusOK)
	expect(t, "me after reset", c.get("/api/me"), http.StatusOK)
	expect(t, "reset link twice", c.post("/api/auth/password-reset/confirm", map[string]string{"token": link, "password": newPassword}), http.StatusBadRequest)

	expect(t, "session from before the reset", old.get("/api/me"), http.StatusUnauthorized)
	expect(t, "old password", old.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password}), http.StatusUnauthorized)
	expect(t, "new password", old.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": newPassword}), http.StatusOK)
}

// TestRoleBoundaries checks each role, and no session, against each gated endpoint.
func TestRoleBoundaries(t *testing.T) {
	e := newEnv(t)
	clients := map[string]*client{"anonymous": e.client(t)}
	ids := map[string]string{}
	for _, role := range []auth.Role{auth.Viewer, auth.Streamer, auth.Moderator, auth.Admin} {
		c, user := e.as(t, string(role), role)
		clients[string(role)] = c
		ids[string(role)] = user["id"].(string)
	}
	target, user := e.signUp(t, "target")
	targetID := user["id"].(string)

	type endpoint struct {
		method, path string
		body         any
		// The status each caller gets.
		want map[string]int
	}
	endpoints := []endpoint{
		{http.MethodGet, "/api/me", nil, map[string]int{"anonymous": 401, "viewer": 200, "streamer": 200, "moderator": 200, "admin": 200}},
		{http.MethodGet, "/api/passkeys", nil, map[string]int{"anonymous": 401, "viewer": 200, "streamer": 200, "moderator": 200, "admin": 200}},
		{http.MethodPost, "/api/passkeys/register/begin", nil, map[string]int{"anonymous": 401, "viewer": 200, "streamer": 200, "moderator": 200, "admin": 200}},
		{http.MethodGet, "/api/moderation/users/target", nil, map[string]int{"anonymous": 401, "viewer": 403, "streamer": 403, "moderator": 200, "admin": 200}},
		{http.MethodGet, "/api/admin/users", nil, map[string]int{"anonymous": 401, "viewer": 403, "streamer": 403, "moderator": 403, "admin": 200}},
		{http.MethodPut, "/api/admin/users/" + targetID + "/role", map[string]string{"role": "streamer"},
			map[string]int{"anonymous": 401, "viewer": 403, "streamer": 403, "moderator": 403, "admin": 200}},
	}
	for _, ep := range endpoints {
		for caller, want := range ep.want {
			got := clients[caller].do(ep.method, ep.path, ep.body)
			if got.status != want {
				t.Errorf("%s %s as %s: status %d %v, want %d", ep.method, ep.path, caller, got.status, got.body, want)
			}
		}
	}

	// Moderators see names and roles, not email addresses.
	got := clients["moderator"].get("/api/moderation/users/TARGET")
	if got.body["name"] != "target" || got.body["role"] != "streamer" || got.body["email"] != nil {
		t.Fatalf("moderator lookup = %v", got.body)
	}
	expect(t, "lookup of an unknown name", clients["moderator"].get("/api/moderation/users/nobody"), http.StatusNotFound)

	got = clients["admin"].get("/api/admin/users")
	if users := got.body["users"].([]any); len(users) != 5 {
		t.Fatalf("admin user list has %d users, want 5", len(users))
	}

	// A new role applies to the user's next request, without signing in again.
	expect(t, "target before promotion", target.get("/api/moderation/users/admin"), http.StatusForbidden)
	admin := clients["admin"]
	expect(t, "promote", admin.do(http.MethodPut, "/api/admin/users/"+targetID+"/role", map[string]string{"role": "moderator"}), http.StatusOK)
	expect(t, "target after promotion", target.get("/api/moderation/users/admin"), http.StatusOK)

	expect(t, "unknown role", admin.do(http.MethodPut, "/api/admin/users/"+targetID+"/role", map[string]string{"role": "owner"}), http.StatusBadRequest)
	expect(t, "own role", admin.do(http.MethodPut, "/api/admin/users/"+ids["admin"]+"/role", map[string]string{"role": "viewer"}), http.StatusBadRequest)
	expect(t, "unknown user", admin.do(http.MethodPut, "/api/admin/users/00000000-0000-0000-0000-000000000000/role", map[string]string{"role": "viewer"}), http.StatusNotFound)
	expect(t, "malformed user id", admin.do(http.MethodPut, "/api/admin/users/x/role", map[string]string{"role": "viewer"}), http.StatusNotFound)
}

func TestNameAvailable(t *testing.T) {
	e := newEnv(t)
	e.signUp(t, "alice")
	c := e.client(t)
	for name, want := range map[string]bool{"alice": false, "ALICE": false, "bob_1": true} {
		got := c.get("/api/auth/name-available?name=" + name)
		expect(t, "check "+name, got, http.StatusOK)
		if got.body["available"] != want {
			t.Fatalf("%s: body = %v", name, got.body)
		}
	}
	expect(t, "bad name", c.get("/api/auth/name-available?name=b%20o"), http.StatusBadRequest)
	expect(t, "no name", c.get("/api/auth/name-available"), http.StatusBadRequest)

	var limited reply
	for range 25 {
		limited = c.get("/api/auth/name-available?name=bob_1")
	}
	expect(t, "after a burst", limited, http.StatusTooManyRequests)
	if limited.header.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After")
	}
}

func TestSignInIsRateLimited(t *testing.T) {
	e := newEnv(t)
	e.signUp(t, "alice")
	c := e.client(t)
	wrong := map[string]string{"email": "alice@example.com", "password": "wrong horse battery"}
	for i := range 5 {
		expect(t, fmt.Sprintf("wrong password %d", i+1), c.post("/api/auth/sign-in", wrong), http.StatusUnauthorized)
	}
	got := c.post("/api/auth/sign-in", map[string]string{"email": "ALICE@example.com", "password": password})
	expect(t, "sign in after five failures", got, http.StatusTooManyRequests)
	if got.header.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After")
	}
	// Other addresses are not affected.
	expect(t, "another address", c.post("/api/auth/sign-in", map[string]string{"email": "bob@example.com", "password": password}), http.StatusUnauthorized)
}

func TestCrossOriginWritesAreRefused(t *testing.T) {
	e := newEnv(t)
	c := e.client(t)
	body := map[string]string{"email": "alice@example.com", "password": password}
	expect(t, "cross-site fetch", c.do(http.MethodPost, "/api/auth/sign-in", body, "Sec-Fetch-Site", "cross-site"), http.StatusForbidden)
	expect(t, "other origin", c.do(http.MethodPost, "/api/auth/sign-in", body, "Origin", "https://evil.example"), http.StatusForbidden)
	expect(t, "form post", c.do(http.MethodPost, "/api/auth/sign-in", body, "Content-Type", "application/x-www-form-urlencoded"), http.StatusUnsupportedMediaType)
	expect(t, "same-origin fetch", c.do(http.MethodPost, "/api/auth/sign-in", body, "Sec-Fetch-Site", "same-origin"), http.StatusUnauthorized)
}

// TestSecretsAreNotLogged runs every flow that handles a password or token and
// checks the log, including the error path that logs.
func TestSecretsAreNotLogged(t *testing.T) {
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	e := newEnv(t)
	c, user := e.signUp(t, "alice")
	expect(t, "reset", c.post("/api/auth/password-reset", map[string]string{"email": "alice@example.com"}), http.StatusAccepted)
	resetToken := token(t, e.mail.last(t), "reset")
	got := c.post("/api/auth/password-reset/confirm", map[string]string{"token": resetToken, "password": "a new password, longer"})
	expect(t, "confirm reset", got, http.StatusOK)
	session := sessionCookie(t, got.header).Value
	admin, _ := e.as(t, "admin", auth.Admin)
	expect(t, "set role", admin.do(http.MethodPut, "/api/admin/users/"+user["id"].(string)+"/role", map[string]string{"role": "streamer"}), http.StatusOK)
	// A broken database makes the handlers log their errors.
	e.db.Close()
	c.post("/api/auth/sign-in", map[string]string{"email": "alice@example.com", "password": password})
	c.post("/api/auth/verify-email", map[string]string{"token": resetToken})

	out := logs.String()
	if !strings.Contains(out, "auth: sign in") || !strings.Contains(out, "set the role") {
		t.Fatalf("expected error and audit lines in the log, got:\n%s", out)
	}
	for _, secret := range []string{password, "a new password, longer", resetToken, session, "alice@example.com"} {
		if strings.Contains(out, secret) {
			t.Fatalf("log contains %q:\n%s", secret, out)
		}
	}
}

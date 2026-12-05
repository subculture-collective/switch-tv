package auth_test

import (
	"bytes"
	"crypto/sha256"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/subculture-collective/switch-tv/control/auth"
)

func TestStreamKeys(t *testing.T) {
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	e := newEnv(t)
	internalServer := httptest.NewServer(e.service.InternalHandler())
	t.Cleanup(internalServer.Close)
	internal := &client{t: t, http: internalServer.Client(), base: internalServer.URL}
	authorize := func(what, key string, status int) reply {
		t.Helper()
		got := internal.post("/internal/ingest/authorize", map[string]string{"key": key})
		expect(t, what, got, status)
		return got
	}

	viewer, _ := e.signUp(t, "viewer")
	expect(t, "viewer reads a key", viewer.get("/api/stream-key"), http.StatusForbidden)
	expect(t, "viewer makes a key", viewer.post("/api/stream-key", nil), http.StatusForbidden)
	expect(t, "signed out", e.client(t).post("/api/stream-key", nil), http.StatusUnauthorized)

	alice, user := e.as(t, "Alice", auth.Streamer)
	got := alice.get("/api/stream-key")
	expect(t, "no key yet", got, http.StatusOK)
	if got.body["broadcast"] != "alice.hang" || got.body["created_at"] != nil || got.body["key"] != nil {
		t.Fatalf("before a key = %v", got.body)
	}

	got = alice.post("/api/stream-key", nil)
	expect(t, "make a key", got, http.StatusCreated)
	first, _ := got.body["key"].(string)
	if len(first) < 40 || got.body["broadcast"] != "alice.hang" || got.body["created_at"] == nil {
		t.Fatalf("new key reply = %v", got.body)
	}
	got = alice.get("/api/stream-key")
	if got.body["created_at"] == nil || got.body["key"] != nil {
		t.Fatalf("a key is shown again or not recorded: %v", got.body)
	}
	var stored []byte
	if err := e.db.QueryRow(t.Context(), "SELECT key_hash FROM stream_keys").Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if sum := sha256.Sum256([]byte(first)); !bytes.Equal(stored, sum[:]) {
		t.Fatal("the stored value is not the key's SHA-256")
	}

	got = authorize("first key", first, http.StatusOK)
	if got.body["broadcast"] != "alice.hang" || got.body["name"] != "Alice" || got.body["user_id"] != user["id"] {
		t.Fatalf("grant = %v", got.body)
	}

	// Rotating stops the old key on the next check.
	got = alice.post("/api/stream-key", nil)
	expect(t, "rotate", got, http.StatusCreated)
	second, _ := got.body["key"].(string)
	if second == "" || second == first {
		t.Fatalf("rotation returned %q", second)
	}
	authorize("rotated-out key", first, http.StatusForbidden)
	authorize("current key", second, http.StatusOK)
	authorize("missing key", "", http.StatusForbidden)
	authorize("made-up key", "not-a-key", http.StatusForbidden)

	// Admins may stream too; losing the role stops the key.
	admin, _ := e.as(t, "admin", auth.Admin)
	got = admin.post("/api/stream-key", nil)
	expect(t, "admin makes a key", got, http.StatusCreated)
	authorize("admin key", got.body["key"].(string), http.StatusOK)
	expect(t, "demote", admin.do(http.MethodPut, "/api/admin/users/"+user["id"].(string)+"/role", map[string]string{"role": "viewer"}), http.StatusOK)
	authorize("key of a demoted streamer", second, http.StatusForbidden)

	// The internal API is not on the public handler.
	expect(t, "internal path on the public API", alice.post("/internal/ingest/authorize", map[string]string{"key": second}), http.StatusNotFound)

	out := logs.String()
	if !strings.Contains(out, "made a new stream key") {
		t.Fatalf("expected an audit line, got:\n%s", out)
	}
	for _, key := range []string{first, second} {
		if strings.Contains(out, key) {
			t.Fatalf("log contains a stream key:\n%s", out)
		}
	}
}

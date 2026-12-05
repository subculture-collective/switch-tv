package auth

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPasswordHash(t *testing.T) {
	h := newHasher()
	encoded := h.hash("correct horse battery")
	if !strings.HasPrefix(encoded, "$argon2id$v=19$m=65536,t=3,p=4$") {
		t.Fatalf("hash = %q", encoded)
	}
	if h.hash("correct horse battery") == encoded {
		t.Fatal("two hashes of one password are equal; the salt is not random")
	}
	for password, want := range map[string]bool{"correct horse battery": true, "correct horse batterY": false, "": false} {
		if got, err := h.verify(password, encoded); err != nil || got != want {
			t.Errorf("verify(%q) = %v, %v; want %v", password, got, err, want)
		}
	}
	if _, err := h.verify("x", "$2a$10$bcrypt"); err == nil {
		t.Error("verify accepted a non-argon2id hash")
	}
}

func TestLimiter(t *testing.T) {
	l := newLimiter(time.Minute, 2)
	now := time.Unix(1_000_000, 0)
	for i, want := range []bool{true, true, false} {
		if ok, _ := l.allow("a", now); ok != want {
			t.Fatalf("attempt %d allowed = %v, want %v", i+1, ok, want)
		}
	}
	if ok, wait := l.allow("a", now); ok || wait <= 0 || wait > time.Minute {
		t.Fatalf("refused attempt: allowed = %v, wait %v", ok, wait)
	}
	if ok, _ := l.allow("b", now); !ok {
		t.Fatal("another key was limited")
	}
	if ok, _ := l.allow("a", now.Add(time.Minute)); !ok {
		t.Fatal("no token after the interval")
	}
	// Idle buckets are dropped.
	l.allow("c", now.Add(time.Hour))
	if len(l.buckets) != 1 {
		t.Fatalf("%d buckets after an hour, want 1", len(l.buckets))
	}
}

func TestBrevo(t *testing.T) {
	var got struct {
		path, key string
		body      brevoEmail
	}
	status := http.StatusCreated
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.path, got.key = r.URL.Path, r.Header.Get("api-key")
		_ = json.NewDecoder(r.Body).Decode(&got.body)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{"code":"unauthorized","message":"Key not found"}`)
	}))
	defer server.Close()

	b := &Brevo{BaseURL: server.URL + "/v3/", APIKey: "xkeysib-test", From: "info@subcult.tv", FromName: "switch-tv"}
	msg := Message{To: "alice@example.com", Subject: "Hi", Text: "Open this:\n\nhttps://localhost/account.html#verify=a<b"}
	if err := b.Send(context.Background(), msg); err != nil {
		t.Fatal(err)
	}
	if got.path != "/v3/smtp/email" || got.key != "xkeysib-test" {
		t.Fatalf("request to %s with key %q", got.path, got.key)
	}
	body := got.body
	if body.Sender.Email != "info@subcult.tv" || body.Sender.Name != "switch-tv" || len(body.To) != 1 || body.To[0].Email != "alice@example.com" ||
		body.Subject != "Hi" || body.TextContent != msg.Text {
		t.Fatalf("body = %+v", body)
	}
	if want := `<p>Open this:</p>` + "\n" + `<p><a href="https://localhost/account.html#verify=a&lt;b">https://localhost/account.html#verify=a&lt;b</a></p>` + "\n"; body.HTMLContent != want {
		t.Fatalf("html = %q, want %q", body.HTMLContent, want)
	}

	status = http.StatusUnauthorized
	err := b.Send(context.Background(), msg)
	if err == nil || !strings.Contains(err.Error(), "401") || strings.Contains(err.Error(), "xkeysib-test") {
		t.Fatalf("error = %v", err)
	}
}

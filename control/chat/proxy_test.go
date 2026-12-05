package chat

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Every request here is answered before the service touches NATS.
func TestProxyReplies(t *testing.T) {
	refused := func(code int, message string) string {
		return fmt.Sprintf(`{"error":{"code":%d,"message":%q}}`, code, message)
	}
	badRequest := func(message string) string { return refused(codeBadRequest, message) }
	const badText = "invalid text: need 1 to 500 characters on one line"
	call := func(method, role, data string) string {
		identity := `"user":"u1","meta":{"name":"alice","role":"` + role + `"},`
		if role == "" {
			identity = `"user":"",`
		}
		return `{` + identity + `"method":"` + method + `","data":{` + data + `}}`
	}
	send := func(channel, text string) string {
		return call("chat:send", "viewer", `"channel":"`+channel+`","text":"`+text+`"`)
	}
	const messageID = `"id":"KNLBV4WQGEHL2Q6KJZ2M3SGE5Q"`

	tests := []struct {
		name, body, want string
	}{
		{"malformed rpc", `{`, badRequest("invalid request")},
		{"oversized rpc", send("chat:a", strings.Repeat("a", maxRequestBytes)), badRequest("invalid request")},
		{"unknown method", call("chat:purge", "admin", ""), badRequest("unknown method")},
		{"blank text", send("chat:a", "  "), badRequest(badText)},
		{"long text", send("chat:a", strings.Repeat("é", 501)), badRequest(badText)},
		{"two lines", send("chat:a", `a\nb`), badRequest(badText)},
		{"other namespace", send("news:a", "hi"), badRequest("invalid channel")},
		{"wildcard channel", send("chat:>", "hi"), badRequest("invalid channel")},
		{"empty word in channel", send("chat:a..b", "hi"), badRequest("invalid channel")},
		{"long channel", send("chat:"+strings.Repeat("a", 101), "hi"), badRequest("invalid channel")},
		{"history of a wildcard", call("chat:history", "", `"channel":"chat:*"`), badRequest("invalid channel")},
		{"guest sends", call("chat:send", "", `"channel":"chat:a","text":"hi"`), refused(codeSignIn, "sign in to send messages")},
		{"user without a name", `{"user":"u1","method":"chat:send","data":{"channel":"chat:a","text":"hi"}}`, refused(codeSignIn, "sign in to send messages")},
		{"guest deletes", call("chat:delete", "", `"channel":"chat:a",`+messageID), refused(codeForbidden, "only moderators can do that")},
		{"viewer deletes", call("chat:delete", "viewer", `"channel":"chat:a",`+messageID), refused(codeForbidden, "only moderators can do that")},
		{"streamer bans", call("chat:ban", "streamer", `"channel":"chat:a","user_id":"u2"`), refused(codeForbidden, "only moderators can do that")},
		{"viewer times out", call("chat:timeout", "viewer", `"channel":"chat:a","user_id":"u2","seconds":60`), refused(codeForbidden, "only moderators can do that")},
		{"viewer unbans", call("chat:unban", "viewer", `"channel":"chat:a","user_id":"u2"`), refused(codeForbidden, "only moderators can do that")},
		{"viewer sets slow mode", call("chat:slow", "viewer", `"channel":"chat:a","seconds":5`), refused(codeForbidden, "only moderators can do that")},
		{"delete without an id", call("chat:delete", "moderator", `"channel":"chat:a"`), badRequest("invalid message id")},
		{"ban of a wildcard", call("chat:ban", "moderator", `"channel":"chat:a","user_id":">"`), badRequest("invalid user id")},
		{"ban of oneself", call("chat:ban", "admin", `"channel":"chat:a","user_id":"u1"`), badRequest("you cannot do that to yourself")},
		{"endless time-out", call("chat:timeout", "moderator", `"channel":"chat:a","user_id":"u2","seconds":1209601`), badRequest("seconds must be 1 to 1209600")},
		{"time-out without a length", call("chat:timeout", "moderator", `"channel":"chat:a","user_id":"u2"`), badRequest("seconds must be 1 to 1209600")},
		{"negative slow mode", call("chat:slow", "moderator", `"channel":"chat:a","seconds":-1`), badRequest("seconds must be 0 to 600")},
		{"user history for a viewer", call("chat:user", "viewer", `"user_id":"u2"`), refused(codeForbidden, "only moderators can do that")},
		{"user history of a wildcard", call("chat:user", "moderator", `"user_id":"u2.>"`), badRequest("invalid user id")},
		{"audit log for a moderator", call("chat:audit", "moderator", ""), refused(codeForbidden, "only admins can do that")},
		{"audit log for a guest", call("chat:audit", "", ""), refused(codeForbidden, "only admins can do that")},
	}
	service, err := newService(Config{UserBurst: 100})
	if err != nil {
		t.Fatal(err)
	}
	handler := service.Handler()
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/centrifugo/rpc", strings.NewReader(tt.body)))

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
			}
			if got := strings.TrimSpace(rec.Body.String()); got != tt.want {
				t.Fatalf("body = %s, want %s", got, tt.want)
			}
		})
	}
}

func TestBlocklist(t *testing.T) {
	list, err := newBlocklist([]string{"Spam", "buy followers"})
	if err != nil {
		t.Fatal(err)
	}
	for text, want := range map[string]bool{
		"spam":                       true,
		"no SPAM, please":            true,
		"ｓｐａｍ":                       true, // full-width letters
		"sp\u200bam":                 true, // a zero-width space inside
		"BUY... followers!":          true,
		"spammer":                    false,
		"antispam":                   false,
		"buy more followers":         false,
		"I would not buy a follower": false,
	} {
		if got := list.matches(text); got != want {
			t.Errorf("matches(%q) = %v, want %v", text, got, want)
		}
	}
	if _, err := newBlocklist([]string{"!!!"}); err == nil {
		t.Error("a term without letters or digits was accepted")
	}
}

func TestPacer(t *testing.T) {
	var p pacer
	now := time.Unix(1_000_000, 0)
	if wait := p.take("a", time.Minute, now); wait != 0 {
		t.Fatalf("first message: wait %v", wait)
	}
	if wait := p.take("a", time.Minute, now.Add(45*time.Second)); wait != 15*time.Second {
		t.Fatalf("too soon: wait %v", wait)
	}
	if wait := p.take("b", time.Minute, now); wait != 0 {
		t.Fatalf("another key: wait %v", wait)
	}
	if wait := p.take("a", time.Minute, now.Add(time.Minute)); wait != 0 {
		t.Fatalf("after the interval: wait %v", wait)
	}
	p.take("c", time.Minute, now.Add(time.Hour))
	if len(p.last) != 1 {
		t.Fatalf("%d keys after an hour, want 1", len(p.last))
	}
}

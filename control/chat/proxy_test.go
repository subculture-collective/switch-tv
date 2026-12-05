package chat

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Every request here is answered before the service touches NATS.
func TestProxyReplies(t *testing.T) {
	const badName = `{"disconnect":{"code":4501,"reason":"invalid name"}}`
	badRequest := func(message string) string {
		return `{"error":{"code":400,"message":"` + message + `"}}`
	}
	const badText = "invalid text: need 1 to 500 characters on one line"
	send := func(channel, text string) string {
		return `{"user":"alice","method":"chat:send","data":{"channel":"` + channel + `","text":"` + text + `"}}`
	}

	tests := []struct {
		name, path, body, want string
	}{
		{"connect", "/centrifugo/connect", `{"data":{"name":" alice "}}`, `{"result":{"user":"alice"}}`},
		{"connect without name", "/centrifugo/connect", `{}`, badName},
		{"connect with long name", "/centrifugo/connect", `{"data":{"name":"` + strings.Repeat("a", 33) + `"}}`, badName},
		{"connect with newline in name", "/centrifugo/connect", `{"data":{"name":"a\nb"}}`, badName},
		{"malformed rpc", "/centrifugo/rpc", `{`, badRequest("invalid request")},
		{"oversized rpc", "/centrifugo/rpc", send("chat:a", strings.Repeat("a", maxRequestBytes)), badRequest("invalid request")},
		{"unknown method", "/centrifugo/rpc", `{"method":"chat:delete"}`, badRequest("unknown method")},
		{"blank text", "/centrifugo/rpc", send("chat:a", "  "), badRequest(badText)},
		{"long text", "/centrifugo/rpc", send("chat:a", strings.Repeat("é", 501)), badRequest(badText)},
		{"other namespace", "/centrifugo/rpc", send("news:a", "hi"), badRequest("invalid channel")},
		{"wildcard channel", "/centrifugo/rpc", send("chat:>", "hi"), badRequest("invalid channel")},
		{"empty word in channel", "/centrifugo/rpc", send("chat:a..b", "hi"), badRequest("invalid channel")},
		{"long channel", "/centrifugo/rpc", send("chat:"+strings.Repeat("a", 101), "hi"), badRequest("invalid channel")},
		{"history of a wildcard", "/centrifugo/rpc", `{"method":"chat:history","data":{"channel":"chat:*"}}`, badRequest("invalid channel")},
	}
	handler := (&Service{}).Handler()
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, tt.path, strings.NewReader(tt.body)))

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
			}
			if got := strings.TrimSpace(rec.Body.String()); got != tt.want {
				t.Fatalf("body = %s, want %s", got, tt.want)
			}
		})
	}
}

package auth_test

import (
	"maps"
	"net/http"
	"testing"

	"github.com/subculture-collective/switch-tv/control/auth"
)

func TestChannelNames(t *testing.T) {
	e := newEnv(t)
	e.as(t, "Alice", auth.Streamer)
	e.as(t, "boss", auth.Admin)
	_, user := e.as(t, "carol", auth.Streamer)
	e.signUp(t, "viewer")

	names := func(broadcasts ...string) map[string]string {
		t.Helper()
		got, err := e.service.ChannelNames(t.Context(), broadcasts)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	got := names("alice.hang", "boss.hang", "carol.hang", "viewer.hang", "nobody.hang", "alice", "Alice.hang", "alice.hang/transcode.hang")
	want := map[string]string{"alice.hang": "Alice", "boss.hang": "boss", "carol.hang": "carol"}
	if !maps.Equal(got, want) {
		t.Fatalf("channels = %v, want %v", got, want)
	}
	if got := names(); len(got) != 0 {
		t.Fatalf("channels of nothing = %v", got)
	}

	// Losing the role ends the channel.
	admin, _ := e.as(t, "demoter", auth.Admin)
	expect(t, "demote", admin.do(http.MethodPut, "/api/admin/users/"+user["id"].(string)+"/role", map[string]string{"role": "viewer"}), http.StatusOK)
	if got := names("carol.hang"); len(got) != 0 {
		t.Fatalf("channels after demotion = %v", got)
	}
}

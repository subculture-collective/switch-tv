package directory

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

type fake struct {
	t         *testing.T
	d         *Directory
	handler   http.Handler
	announced []string
	err       error
	reads     int
	clock     time.Time
}

// newFake serves a directory whose relay and clock the test controls. alice and
// bob are channels.
func newFake(t *testing.T) *fake {
	f := &fake{t: t, clock: time.Unix(1_800_000_000, 0)}
	f.d = New(Config{
		Announced: func(context.Context) ([]string, error) {
			f.reads++
			return f.announced, f.err
		},
		ChannelNames: func(_ context.Context, broadcasts []string) (map[string]string, error) {
			names := map[string]string{}
			for broadcast, name := range map[string]string{"alice.hang": "Alice", "bob.hang": "bob"} {
				if slices.Contains(broadcasts, broadcast) {
					names[broadcast] = name
				}
			}
			return names, nil
		},
		ClientIP:  func(r *http.Request) string { return r.RemoteAddr },
		Heartbeat: 10 * time.Second,
	})
	f.d.now = func() time.Time { return f.clock }
	f.handler = f.d.Handler()
	return f
}

// channels asks for the directory after the last reading has aged out.
func (f *fake) channels() []Channel {
	f.t.Helper()
	f.clock = f.clock.Add(refreshEvery)
	status, body := f.get()
	if status != http.StatusOK {
		f.t.Fatalf("directory: %d %s", status, body)
	}
	var reply struct{ Channels []Channel }
	if err := json.Unmarshal([]byte(body), &reply); err != nil || reply.Channels == nil {
		f.t.Fatalf("directory reply %q: %v", body, err)
	}
	return reply.Channels
}

func (f *fake) get() (int, string) {
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/directory", nil))
	return w.Code, w.Body.String()
}

func (f *fake) post(addr, contentType, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/api/directory/heartbeat", strings.NewReader(body))
	r.RemoteAddr = addr
	r.Header.Set("Content-Type", contentType)
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	return w
}

func (f *fake) beat(addr string, viewer int, broadcast string) {
	f.t.Helper()
	w := f.post(addr, "application/json", fmt.Sprintf(`{"viewer":"viewer-%016d","broadcast":%q}`, viewer, broadcast))
	if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != `{"interval_ms":10000}` {
		f.t.Fatalf("heartbeat: %d %s", w.Code, w.Body)
	}
}

func TestListsAnnouncedChannelsWithViewers(t *testing.T) {
	f := newFake(t)
	if got := f.channels(); len(got) != 0 {
		t.Fatalf("with nothing announced: %v", got)
	}
	// A viewer waiting before the stream starts counts once it does.
	f.beat("a", 1, "bob.hang")
	// Only users' channels are listed, not every broadcast.
	f.announced = []string{"alice.hang", "bob.hang", "test.hang", "bob.hang/transcode.hang"}
	f.beat("a", 2, "bob.hang")
	f.beat("a", 2, "bob.hang")
	f.beat("b", 2, "bob.hang")
	f.beat("a", 3, "alice.hang")
	want := []Channel{{"bob", "bob.hang", 3}, {"Alice", "alice.hang", 1}}
	if got := f.channels(); !reflect.DeepEqual(got, want) {
		t.Fatalf("directory = %v, want %v", got, want)
	}
	f.announced = []string{"alice.hang"}
	if got := f.channels(); !reflect.DeepEqual(got, want[1:]) {
		t.Fatalf("after bob ended = %v", got)
	}
}

func TestViewersExpire(t *testing.T) {
	f := newFake(t)
	f.announced = []string{"alice.hang"}
	f.beat("a", 1, "alice.hang")
	f.beat("a", 2, "alice.hang")
	// Viewer 1 reports again; viewer 2 may miss one heartbeat but not two.
	f.clock = f.clock.Add(20 * time.Second)
	f.beat("a", 1, "alice.hang")
	if got := f.channels()[0].Viewers; got != 2 {
		t.Fatalf("after one missed heartbeat: %d viewers", got)
	}
	f.clock = f.clock.Add(5 * time.Second)
	if got := f.channels()[0].Viewers; got != 1 {
		t.Fatalf("after two missed heartbeats: %d viewers", got)
	}
	f.clock = f.clock.Add(time.Minute)
	if got := f.channels()[0].Viewers; got != 0 || len(f.d.viewers.beats) != 0 || len(f.d.viewers.perAddr) != 0 {
		t.Fatalf("after everyone left: %d viewers, %v", got, f.d.viewers.perAddr)
	}
}

func TestOneAddressCannotAddViewersWithoutLimit(t *testing.T) {
	f := newFake(t)
	f.announced = []string{"alice.hang"}
	for i := range maxViewersPerAddr + 50 {
		f.beat("a", i, "alice.hang")
	}
	f.beat("b", 1, "alice.hang")
	if got := f.channels()[0].Viewers; got != maxViewersPerAddr+1 {
		t.Fatalf("%d viewers", got)
	}
	// Room comes back as the old ones expire.
	f.clock = f.clock.Add(time.Minute)
	f.beat("a", 9999, "alice.hang")
	if got := f.channels()[0].Viewers; got != 1 {
		t.Fatalf("after expiry: %d viewers", got)
	}
}

func TestHeartbeatRefusals(t *testing.T) {
	f := newFake(t)
	valid := `{"viewer":"0123456789abcdef","broadcast":"alice.hang"}`
	for name, c := range map[string]struct {
		contentType, body string
		status            int
	}{
		"form":          {"text/plain", valid, http.StatusUnsupportedMediaType},
		"not JSON":      {"application/json", "viewer", http.StatusBadRequest},
		"short viewer":  {"application/json", `{"viewer":"1","broadcast":"alice.hang"}`, http.StatusBadRequest},
		"no broadcast":  {"application/json", `{"viewer":"0123456789abcdef"}`, http.StatusBadRequest},
		"huge":          {"application/json", `{"viewer":"` + strings.Repeat("a", 8<<10) + `"}`, http.StatusBadRequest},
		"not a channel": {"application/json", `{"viewer":"0123456789abcdef","broadcast":"a/b.hang"}`, http.StatusOK},
		"a channel":     {"application/json", valid, http.StatusOK},
	} {
		if w := f.post("a", c.contentType, c.body); w.Code != c.status {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if got := len(f.d.viewers.beats); got != 1 {
		t.Fatalf("%d viewers kept, want only the channel's", got)
	}
	r := httptest.NewRequest(http.MethodPost, "/api/directory/heartbeat", strings.NewReader(valid))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("cross-site heartbeat: %d", w.Code)
	}
}

func TestRequestsShareOneReading(t *testing.T) {
	f := newFake(t)
	f.channels()
	f.get()
	f.get()
	if f.reads != 1 {
		t.Fatalf("%d reads of the relay", f.reads)
	}
	// A relay that cannot be asked is an error, not an empty directory.
	f.err = errors.New("down")
	f.clock = f.clock.Add(refreshEvery)
	for range 2 {
		if status, body := f.get(); status != http.StatusServiceUnavailable || strings.Contains(body, "down") {
			t.Fatalf("with the relay down: %d %s", status, body)
		}
	}
	if f.reads != 2 {
		t.Fatalf("%d reads of the relay", f.reads)
	}
	f.err = nil
	f.channels()
}

func TestRelay(t *testing.T) {
	var asked string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = r.URL.String()
		if r.URL.Query().Get("jwt") == "refused" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte("alice.hang\nbob.hang/transcode.hang"))
	}))
	defer server.Close()

	relay, err := NewRelay(server.URL + "/?jwt=secret-token")
	if err != nil {
		t.Fatal(err)
	}
	got, err := relay.Announced(t.Context())
	if err != nil || !slices.Equal(got, []string{"alice.hang", "bob.hang/transcode.hang"}) {
		t.Fatalf("announced = %q, %v", got, err)
	}
	if asked != "/announced?jwt=secret-token" {
		t.Fatalf("asked for %q", asked)
	}

	refused, _ := NewRelay(server.URL + "?jwt=refused")
	if _, err := refused.Announced(t.Context()); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("refused: %v", err)
	}
	server.Close()
	if _, err := relay.Announced(t.Context()); err == nil || strings.Contains(err.Error(), "secret-token") {
		t.Fatalf("unreachable relay: %v", err)
	}
	for _, raw := range []string{"", "127.0.0.1:4480", "ftp://relay"} {
		if _, err := NewRelay(raw); err == nil {
			t.Errorf("NewRelay(%q) accepted", raw)
		}
	}
}

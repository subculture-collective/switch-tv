package emote

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/internal/pgtest"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
	"github.com/subculture-collective/zaal/control/internal/s3"
)

func pngOf(t *testing.T, w, h int) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, w, h))); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// A 1x1 lossless WebP.
var webp1x1, _ = base64.StdEncoding.DecodeString("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")

func statusOf(err error) int {
	if e, ok := errors.AsType[*httpError](err); ok {
		return e.status
	}
	return 0
}

func TestChecksImagesByTheirBytes(t *testing.T) {
	var gifData, jpegData bytes.Buffer
	paletted := image.NewPaletted(image.Rect(0, 0, 28, 28), []color.Color{color.Black, color.White})
	if err := gif.Encode(&gifData, paletted, nil); err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(&jpegData, image.NewRGBA(image.Rect(0, 0, 28, 28)), nil); err != nil {
		t.Fatal(err)
	}
	// Noise does not compress: 512x512 of it is far over MaxBytes.
	noisy := image.NewRGBA(image.Rect(0, 0, 512, 512))
	for i := range noisy.Pix {
		noisy.Pix[i] = byte(rand.IntN(256))
	}
	var big bytes.Buffer
	if err := png.Encode(&big, noisy); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name        string
		data        []byte
		status      int
		contentType string
	}{
		{"png", pngOf(t, 112, 112), 0, "image/png"},
		{"largest png", pngOf(t, 512, 512), 0, "image/png"},
		{"gif", gifData.Bytes(), 0, "image/gif"},
		{"webp", webp1x1, 0, "image/webp"},
		{"jpeg", jpegData.Bytes(), http.StatusUnsupportedMediaType, ""},
		{"text", []byte("<svg xmlns='http://www.w3.org/2000/svg'/>"), http.StatusUnsupportedMediaType, ""},
		{"png header only", pngOf(t, 28, 28)[:8], http.StatusUnsupportedMediaType, ""},
		{"empty", nil, http.StatusBadRequest, ""},
		{"too wide", pngOf(t, 513, 28), http.StatusBadRequest, ""},
		{"too tall", pngOf(t, 28, 513), http.StatusBadRequest, ""},
		{"too many bytes", big.Bytes(), http.StatusRequestEntityTooLarge, ""},
	} {
		img, err := checkImage(tc.data)
		if statusOf(err) != tc.status || (tc.status == 0 && err != nil) {
			t.Errorf("%s: err = %v, want status %d", tc.name, err, tc.status)
		}
		if img.contentType != tc.contentType {
			t.Errorf("%s: content type %q, want %q", tc.name, img.contentType, tc.contentType)
		}
	}
}

func TestChecksCodes(t *testing.T) {
	for code, ok := range map[string]bool{
		"Kappa": true, "a1": true, strings.Repeat("x", 25): true,
		"a": false, strings.Repeat("x", 26): false, "with_under": false, "sp ace": false,
		"émote": false, "../x": false, "": false,
	} {
		if err := checkCode(code); (err == nil) != ok {
			t.Errorf("checkCode(%q) = %v", code, err)
		}
	}
}

// memStore is a bucket in memory.
type memStore struct{ objects map[string][]byte }

func (m *memStore) Get(_ context.Context, key string, _ http.Header) (*http.Response, error) {
	data, ok := m.objects[key]
	if !ok {
		return nil, s3.ErrNotFound
	}
	return &http.Response{StatusCode: http.StatusOK, ContentLength: int64(len(data)), Body: io.NopCloser(bytes.NewReader(data))}, nil
}

func (m *memStore) Put(_ context.Context, key string, body []byte, _ string) error {
	m.objects[key] = bytes.Clone(body)
	return nil
}

func (m *memStore) Delete(_ context.Context, key string) error {
	delete(m.objects, key)
	return nil
}

type emoteTest struct {
	t     *testing.T
	pool  *pgxpool.Pool
	store *memStore
	h     *Handler
	mux   *http.ServeMux
	// users by name: their IDs, sent as the X-Test-User header.
	users map[string]string
}

func newEmoteTest(t *testing.T) *emoteTest {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := uint32(l.Addr().(*net.TCPAddr).Port)
	_ = l.Close()
	pg, err := pgtest.Start(port, "")
	if err != nil {
		t.Fatalf("%v (the first run downloads Postgres from Maven Central)", err)
	}
	t.Cleanup(func() { _ = pg.Stop() })
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, pg.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := auth.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	// Twice: the second run finds nothing to do.
	for range 2 {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatal(err)
		}
	}
	et := &emoteTest{t: t, pool: pool, store: &memStore{objects: map[string][]byte{}}, users: map[string]string{}}
	for name, role := range map[string]auth.Role{"Alice_1": auth.Streamer, "bob_2": auth.Streamer, "viewer_3": auth.Viewer, "mod_4": auth.Moderator, "admin_5": auth.Admin} {
		var id string
		if err := pool.QueryRow(ctx, "INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id",
			name+"@example.com", name, role).Scan(&id); err != nil {
			t.Fatal(err)
		}
		et.users[name] = id
	}
	et.h = New(pool, et.store, func(r *http.Request) (*auth.User, error) {
		id := r.Header.Get("X-Test-User")
		if id == "" {
			return nil, nil
		}
		u := &auth.User{ID: id}
		err := pool.QueryRow(r.Context(), "SELECT name, role FROM users WHERE id = $1", id).Scan(&u.Name, &u.Role)
		return u, err
	})
	et.mux = http.NewServeMux()
	et.h.Routes(et.mux)
	return et
}

func (et *emoteTest) do(method, path, user string, body any) *httptest.ResponseRecorder {
	et.t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			et.t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	r := httptest.NewRequest(method, path, reader)
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if user != "" {
		r.Header.Set("X-Test-User", et.users[user])
	}
	w := httptest.NewRecorder()
	et.mux.ServeHTTP(w, r)
	return w
}

func (et *emoteTest) upload(user, channel, code string, image []byte) *httptest.ResponseRecorder {
	et.t.Helper()
	return et.do("POST", "/api/channels/"+channel+"/emotes", user, map[string]any{"code": code, "image": image})
}

func (et *emoteTest) list(channel string) []Emote {
	et.t.Helper()
	w := et.do("GET", "/api/channels/"+channel+"/emotes", "", nil)
	if w.Code != http.StatusOK {
		et.t.Fatalf("list %s: %d %s", channel, w.Code, w.Body)
	}
	var reply struct{ Emotes []Emote }
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil {
		et.t.Fatal(err)
	}
	return reply.Emotes
}

func TestStreamerUploadsListsAndDeletesEmotes(t *testing.T) {
	et := newEmoteTest(t)
	data := pngOf(t, 56, 28)

	w := et.upload("Alice_1", "alice_1", "Wave", data)
	if w.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", w.Code, w.Body)
	}
	var made Emote
	_ = json.Unmarshal(w.Body.Bytes(), &made)
	if made.Code != "Wave" || made.Width != 56 || made.Height != 28 ||
		!strings.HasPrefix(made.URL, "/api/emotes/alice_1/Wave-") || !strings.HasSuffix(made.URL, ".png") {
		t.Fatalf("made %+v", made)
	}
	key := strings.TrimPrefix(made.URL, "/api/")
	if !bytes.Equal(et.store.objects[key], data) {
		t.Fatalf("stored %v under %s", len(et.store.objects), key)
	}
	if got := et.list("alice_1"); len(got) != 1 || got[0] != made {
		t.Fatalf("list = %+v", got)
	}

	// Anyone can fetch the image, with the type found at upload and a long cache.
	w = et.do("GET", made.URL, "", nil)
	if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), data) {
		t.Fatalf("image: %d", w.Code)
	}
	for name, want := range map[string]string{
		"Content-Type":            "image/png",
		"Cache-Control":           "public, max-age=31536000, immutable",
		"X-Content-Type-Options":  "nosniff",
		"Content-Security-Policy": "default-src 'none'; sandbox",
	} {
		if got := w.Header().Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}

	// The same code in another case is taken.
	if w := et.upload("Alice_1", "alice_1", "wave", pngOf(t, 28, 28)); w.Code != http.StatusConflict {
		t.Errorf("duplicate code: %d %s", w.Code, w.Body)
	}

	if w := et.do("DELETE", "/api/channels/alice_1/emotes/Wave", "Alice_1", nil); w.Code != http.StatusNoContent {
		t.Fatalf("delete: %d %s", w.Code, w.Body)
	}
	if len(et.store.objects) != 0 || len(et.list("alice_1")) != 0 {
		t.Errorf("left %d objects", len(et.store.objects))
	}
	if w := et.do("GET", made.URL, "", nil); w.Code != http.StatusNotFound {
		t.Errorf("deleted image: %d", w.Code)
	}
	if w := et.do("DELETE", "/api/channels/alice_1/emotes/Wave", "Alice_1", nil); w.Code != http.StatusNotFound {
		t.Errorf("second delete: %d", w.Code)
	}
}

func TestOnlyTheStreamerOrAnAdminChangesEmotes(t *testing.T) {
	et := newEmoteTest(t)
	data := pngOf(t, 28, 28)
	for _, tc := range []struct {
		user, channel string
		status        int
	}{
		{"", "alice_1", http.StatusUnauthorized},
		{"viewer_3", "alice_1", http.StatusForbidden},
		{"mod_4", "alice_1", http.StatusForbidden},
		{"bob_2", "alice_1", http.StatusForbidden},
		// A viewer has no channel, even their own.
		{"viewer_3", "viewer_3", http.StatusNotFound},
		{"Alice_1", "nobody", http.StatusNotFound},
		{"Alice_1", "Alice_1", http.StatusNotFound},
		{"admin_5", "alice_1", http.StatusCreated},
	} {
		if w := et.upload(tc.user, tc.channel, "Hi", data); w.Code != tc.status {
			t.Errorf("%q uploads to %s: %d %s, want %d", tc.user, tc.channel, w.Code, w.Body, tc.status)
		}
	}
	for _, user := range []string{"", "viewer_3", "bob_2"} {
		if w := et.do("DELETE", "/api/channels/alice_1/emotes/Hi", user, nil); w.Code == http.StatusNoContent {
			t.Errorf("%q deleted alice's emote", user)
		}
	}
	if len(et.list("alice_1")) != 1 {
		t.Fatal("alice's emote is gone")
	}
	if w := et.do("DELETE", "/api/channels/alice_1/emotes/Hi", "admin_5", nil); w.Code != http.StatusNoContent {
		t.Errorf("admin delete: %d %s", w.Code, w.Body)
	}

	// Another site cannot make a signed-in streamer's browser upload.
	r := httptest.NewRequest("POST", "/api/channels/alice_1/emotes", strings.NewReader("{}"))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	r.Header.Set("X-Test-User", et.users["Alice_1"])
	w := httptest.NewRecorder()
	et.mux.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Errorf("cross-site upload: %d", w.Code)
	}
}

func TestRefusesBadUploads(t *testing.T) {
	et := newEmoteTest(t)
	for _, tc := range []struct {
		name   string
		body   any
		status int
	}{
		{"bad code", map[string]any{"code": "no_way", "image": pngOf(t, 28, 28)}, http.StatusBadRequest},
		{"no image", map[string]any{"code": "Hi"}, http.StatusBadRequest},
		{"not an image", map[string]any{"code": "Hi", "image": []byte("%PDF-1.7 not an image")}, http.StatusUnsupportedMediaType},
		{"too big", map[string]any{"code": "Hi", "image": pngOf(t, 600, 28)}, http.StatusBadRequest},
		{"body over the limit", map[string]any{"code": "Hi", "image": make([]byte, MaxBytes+4096)}, http.StatusRequestEntityTooLarge},
		{"not JSON", "x", http.StatusBadRequest},
	} {
		if w := et.do("POST", "/api/channels/alice_1/emotes", "Alice_1", tc.body); w.Code != tc.status {
			t.Errorf("%s: %d %s, want %d", tc.name, w.Code, w.Body, tc.status)
		}
	}
	r := httptest.NewRequest("POST", "/api/channels/alice_1/emotes", strings.NewReader("code=Hi"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("X-Test-User", et.users["Alice_1"])
	w := httptest.NewRecorder()
	et.mux.ServeHTTP(w, r)
	if w.Code != http.StatusUnsupportedMediaType {
		t.Errorf("form body: %d", w.Code)
	}
	if len(et.store.objects) != 0 {
		t.Errorf("stored %d objects", len(et.store.objects))
	}
}

func TestLimitsEmotesPerChannel(t *testing.T) {
	et := newEmoteTest(t)
	// No rate limit here: this test is about the count.
	et.h.limit = ratelimit.New(time.Nanosecond, 1000)
	data := pngOf(t, 28, 28)
	for i := range MaxPerChannel {
		if w := et.upload("Alice_1", "alice_1", fmt.Sprintf("e%d", i), data); w.Code != http.StatusCreated {
			t.Fatalf("emote %d: %d %s", i, w.Code, w.Body)
		}
	}
	if w := et.upload("Alice_1", "alice_1", "OneMore", data); w.Code != http.StatusConflict {
		t.Errorf("emote %d: %d %s", MaxPerChannel+1, w.Code, w.Body)
	}
	if len(et.store.objects) != MaxPerChannel {
		t.Errorf("stored %d objects", len(et.store.objects))
	}
	// Another channel has its own 50.
	if w := et.upload("bob_2", "bob_2", "OneMore", data); w.Code != http.StatusCreated {
		t.Errorf("bob: %d %s", w.Code, w.Body)
	}
	if w := et.do("DELETE", "/api/channels/alice_1/emotes/e0", "Alice_1", nil); w.Code != http.StatusNoContent {
		t.Fatalf("delete: %d", w.Code)
	}
	if w := et.upload("Alice_1", "alice_1", "OneMore", data); w.Code != http.StatusCreated {
		t.Errorf("after a delete: %d %s", w.Code, w.Body)
	}
}

func TestRateLimitsChanges(t *testing.T) {
	et := newEmoteTest(t)
	data := pngOf(t, 28, 28)
	var last int
	for i := range 11 {
		last = et.upload("Alice_1", "alice_1", fmt.Sprintf("e%d", i), data).Code
	}
	if last != http.StatusTooManyRequests {
		t.Errorf("11th change: %d", last)
	}
}

func TestListIsPublicAndUnknownChannelsAreNotFound(t *testing.T) {
	et := newEmoteTest(t)
	if got := et.list("bob_2"); got == nil || len(got) != 0 {
		t.Errorf("empty list = %#v, want []", got)
	}
	w := et.do("GET", "/api/channels/bob_2/emotes", "", nil)
	if !strings.Contains(w.Body.String(), `"emotes":[]`) {
		t.Errorf("empty list body %s", w.Body)
	}
	for _, path := range []string{"/api/channels/nobody/emotes", "/api/channels/viewer_3/emotes", "/api/emotes/alice_1/x.png", "/api/emotes/alice_1/Hi-0123456789abcdef.svg"} {
		if w := et.do("GET", path, "", nil); w.Code != http.StatusNotFound {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
}

func TestWithoutABucketWritesAnswer503(t *testing.T) {
	et := newEmoteTest(t)
	et.h.store = nil
	if w := et.upload("Alice_1", "alice_1", "Hi", pngOf(t, 28, 28)); w.Code != http.StatusServiceUnavailable {
		t.Errorf("upload: %d", w.Code)
	}
}

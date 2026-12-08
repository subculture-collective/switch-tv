package vod

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/channel"
	"github.com/subculture-collective/zaal/control/internal/pgtest"
)

// mediaFragment is a moof and mdat for samples of these durations, starting at
// decode time start, the first a sync sample if sync and the rest not.
func mediaFragment(start uint64, durations []uint32, sync bool) []byte {
	tfhd := box("tfhd", []byte{0, 0, 0, 0}, []byte{0, 0, 0, 1})
	tfdt := box("tfdt", []byte{1, 0, 0, 0}, binary.BigEndian.AppendUint64(nil, start))
	// Flags: data offset, sample duration, sample flags.
	run := []byte{0, 0, 0x05, 0x01}
	run = binary.BigEndian.AppendUint32(run, uint32(len(durations)))
	run = binary.BigEndian.AppendUint32(run, 0)
	for i, d := range durations {
		flags := uint32(sampleNonSync)
		if i == 0 && sync {
			flags = 0
		}
		run = binary.BigEndian.AppendUint32(binary.BigEndian.AppendUint32(run, d), flags)
	}
	moof := box("moof", box("traf", tfhd, tfdt, box("trun", run)))
	return append(moof, box("mdat", bytes.Repeat([]byte{7}, 100*len(durations)))...)
}

func TestReadsFragments(t *testing.T) {
	data := append(mediaFragment(90000, []uint32{3000, 3000}, true), mediaFragment(96000, []uint32{3000}, false)...)
	frags, ok := readFragments(data, defaults{})
	if !ok || len(frags) != 2 {
		t.Fatalf("fragments = %+v %v", frags, ok)
	}
	first := len(mediaFragment(90000, []uint32{3000, 3000}, true))
	if frags[0] != (fragment{0, int64(first), 90000, 6000, true}) ||
		frags[1] != (fragment{int64(first), int64(len(data) - first), 96000, 3000, false}) {
		t.Errorf("fragments = %+v", frags)
	}
	for _, junk := range [][]byte{nil, []byte("junk"), box("mdat", []byte{1})} {
		if _, ok := readFragments(junk, defaults{}); ok {
			t.Errorf("read %q", junk)
		}
	}
}

// One second at 90 kHz, the video's timescale, and at 48 kHz, the sound's.
const videoSecond, audioSecond = 90000, 48000

var clipStart = time.Date(2026, 12, 5, 21, 0, 0, 0, time.UTC)

// segmentMedia is a 4 s segment starting at second n: for the video, four 1 s
// fragments with a sync sample every 2 s; for the sound, eight of 0.5 s.
func segmentMedia(kind string, n int) []byte {
	var media []byte
	for i := range 8 {
		if kind == "video" && i%2 == 0 {
			media = append(media, mediaFragment(uint64(n*videoSecond+i/2*videoSecond), []uint32{30000, 30000, 30000}, i%4 == 0)...)
		}
		if kind == "audio" {
			media = append(media, mediaFragment(uint64(n*audioSecond+i*audioSecond/2), []uint32{24000}, true)...)
		}
	}
	return media
}

// clipRecording stores a recording of count 4 s segments of source, 360p and
// sound. Segments after indexed are left out of index.json, but carry their
// metadata, as during a broadcast.
func clipRecording(m *memStore, count, indexed int, ended bool, written time.Time) {
	base := "rec/alice.hang/" + rec + "/"
	for _, r := range []struct {
		name, kind string
		timescale  int64
		init       []byte
	}{
		{"source", "video", videoSecond, videoInit(1280, 720)},
		{"360p", "video", videoSecond, videoInit(640, 360)},
		{"audio", "audio", audioSecond, audioInit()},
	} {
		var segments []Segment
		for i := range count {
			media := segmentMedia(r.kind, 4*i)
			capture := clipStart.Add(time.Duration(4*i) * time.Second)
			s := Segment{
				URI: fmt.Sprintf("%06d.m4s", i+1), Init: "init-aa.mp4", Timescale: r.timescale,
				Start: int64(4*i) * r.timescale, Duration: 4 * r.timescale, Capture: &capture, Bytes: int64(len(media)),
			}
			key := base + r.name + "/" + s.URI
			m.objects[key] = media
			m.modified[key] = written
			m.meta[key] = http.Header{
				"X-Amz-Meta-Init":      {s.Init},
				"X-Amz-Meta-Timescale": {fmt.Sprint(s.Timescale)},
				"X-Amz-Meta-Start":     {fmt.Sprint(s.Start)},
				"X-Amz-Meta-Duration":  {fmt.Sprint(s.Duration)},
				"X-Amz-Meta-Capture":   {capture.Format(time.RFC3339Nano)},
				"X-Amz-Meta-Bytes":     {fmt.Sprint(s.Bytes)},
			}
			if i < indexed {
				segments = append(segments, s)
			}
		}
		index, _ := json.Marshal(Index{Broadcast: "alice.hang", Track: r.name, Kind: r.kind, Segments: segments, Ended: ended})
		m.objects[base+r.name+"/index.json"] = index
		m.modified[base+r.name+"/index.json"] = written
		m.objects[base+r.name+"/init-aa.mp4"] = r.init
	}
}

type clipTest struct {
	m    *memStore
	h    *Handler
	c    *Clips
	pool *pgxpool.Pool
	now  time.Time
	user string
	// other is a second signed-in user, whose requests carry the cookie "other".
	other string
	mux   *http.ServeMux
	slept int
}

func newClipTest(t *testing.T) *clipTest {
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
	// A clip takes the stream's category from the channel's info.
	if err := channel.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	ct := &clipTest{pool: pool, now: clipStart.Add(time.Hour)}
	if err := pool.QueryRow(ctx, "INSERT INTO users (email, name, password_hash) VALUES ('v@example.com', 'viewer_1', 'x') RETURNING id").Scan(&ct.user); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, "INSERT INTO users (email, name, password_hash) VALUES ('o@example.com', 'viewer_2', 'x') RETURNING id").Scan(&ct.other); err != nil {
		t.Fatal(err)
	}
	_, ct.h = newTest(t)
	ct.m = ct.h.store.(*memStore)
	ct.h.now = func() time.Time { return ct.now }
	signedIn := ct.user
	ct.c = NewClips(ct.h, pool, func(r *http.Request) (string, error) {
		if r.Header.Get("Cookie") == "" {
			return "", nil
		}
		if strings.Contains(r.Header.Get("Cookie"), "other") {
			return ct.other, nil
		}
		return signedIn, nil
	})
	ct.c.sleep = func(context.Context, time.Duration) error {
		ct.slept++
		ct.now = ct.now.Add(time.Second)
		return nil
	}
	ct.mux = http.NewServeMux()
	ct.h.Routes(ct.mux)
	ct.c.Routes(ct.mux)
	return ct
}

func (ct *clipTest) do(method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Cookie", "__Host-session=x")
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	ct.mux.ServeHTTP(w, req)
	return w
}

func (ct *clipTest) create(t *testing.T, body string) Clip {
	t.Helper()
	w := ct.do(http.MethodPost, "/api/clips", body)
	if w.Code != http.StatusCreated {
		t.Fatalf("create %s: %d %s", body, w.Code, w.Body)
	}
	var clip Clip
	if err := json.Unmarshal(w.Body.Bytes(), &clip); err != nil {
		t.Fatal(err)
	}
	return clip
}

// fragmentSize is the size of a video fragment and of a sound one.
var videoFragment, audioFragment = len(mediaFragment(0, []uint32{1, 1, 1}, true)), len(mediaFragment(0, []uint32{1}, true))

func TestClipsARecording(t *testing.T) {
	ct := newClipTest(t)
	clipRecording(ct.m, 4, 4, true, clipStart.Add(20*time.Second))

	// From 5.5 s to 10.5 s: from the video's sync sample at 4 s to the end of
	// its fragment at 11 s.
	clip := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":5500,"duration_ms":5000}`)
	if clip.Broadcast != "alice.hang" || clip.Recording != rec || clip.By != "viewer_1" || clip.DurationMS != 7000 ||
		!clip.StartedAt.Equal(clipStart.Add(4*time.Second)) || clip.Page != "/clip.html?id="+clip.ID ||
		clip.Playlist != "/api/clips/"+clip.ID+"/index.m3u8" {
		t.Errorf("clip = %+v", clip)
	}
	w := ct.do(http.MethodGet, "/api/clips/"+clip.ID, "")
	var got Clip
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || got.ID != clip.ID {
		t.Fatalf("get: %d %s", w.Code, w.Body)
	}

	w = ct.do(http.MethodGet, clip.Playlist, "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "NAME=\"source\",AUDIO=\"audio\"\nsource/index.m3u8\n") ||
		!strings.Contains(w.Body.String(), "RESOLUTION=640x360,NAME=\"360p\"") {
		t.Errorf("multivariant: %d\n%s", w.Code, w.Body)
	}
	vods := "/api/vods/alice.hang/" + rec
	w = ct.do(http.MethodGet, "/api/clips/"+clip.ID+"/source/index.m3u8", "")
	want := fmt.Sprintf(`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MAP:URI="%[1]s/source/init-aa.mp4"
#EXT-X-PROGRAM-DATE-TIME:2026-12-05T21:00:04.000Z
#EXTINF:4.00000,
%[1]s/source/000002.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-12-05T21:00:08.000Z
#EXTINF:3.00000,
#EXT-X-BYTERANGE:%[2]d@0
%[1]s/source/000003.m4s
#EXT-X-ENDLIST
`, vods, 3*videoFragment)
	if w.Body.String() != want {
		t.Errorf("source:\n%s\nwant:\n%s", w.Body, want)
	}
	// The sound follows the source's stretch, from 4 s to 11 s.
	w = ct.do(http.MethodGet, "/api/clips/"+clip.ID+"/audio/index.m3u8", "")
	for _, line := range []string{
		"#EXT-X-PROGRAM-DATE-TIME:2026-12-05T21:00:04.000Z\n#EXTINF:4.00000,\n" + vods + "/audio/000002.m4s\n",
		fmt.Sprintf("#EXTINF:3.00000,\n#EXT-X-BYTERANGE:%d@0\n%s/audio/000003.m4s\n", 6*audioFragment, vods),
	} {
		if !strings.Contains(w.Body.String(), line) {
			t.Errorf("audio lacks %q:\n%s", line, w.Body)
		}
	}
	// The byte ranges come through the recording's own endpoint.
	r := ct.do(http.MethodGet, vods+"/source/000003.m4s", "")
	if r.Code != http.StatusOK {
		t.Errorf("segment: %d", r.Code)
	}

	// The end is cut to the recording's.
	tail := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":14000,"duration_ms":60000}`)
	if tail.DurationMS != 2000 {
		t.Errorf("tail = %d ms", tail.DurationMS)
	}

	// Without channel info a clip has no category; with it, the stream's category then.
	if clip.Category != "" {
		t.Errorf("category without channel info = %q", clip.Category)
	}
	if _, err := ct.pool.Exec(t.Context(), `WITH u AS (
		INSERT INTO users (email, name, password_hash, role) VALUES ('a@example.com', 'Alice', 'x', 'streamer') RETURNING id)
		INSERT INTO channel_info (user_id, category) SELECT id, 'Chess' FROM u`); err != nil {
		t.Fatal(err)
	}
	if got := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":5500,"duration_ms":5000}`); got.Category != "Chess" {
		t.Errorf("category = %q, want Chess", got.Category)
	}

	for body, status := range map[string]int{
		`{"broadcast":"alice.hang","recording":"` + rec + `","start_ms":0,"duration_ms":60001}`:    http.StatusBadRequest,
		`{"broadcast":"alice.hang","recording":"` + rec + `","start_ms":0,"duration_ms":500}`:      http.StatusBadRequest,
		`{"broadcast":"alice.hang","recording":"` + rec + `","start_ms":15500,"duration_ms":5000}`: http.StatusBadRequest,
		`{"broadcast":"alice.hang","recording":"20261204T000000Z","duration_ms":5000}`:             http.StatusNotFound,
		`{"broadcast":"Alice","recording":"` + rec + `","duration_ms":5000}`:                       http.StatusBadRequest,
	} {
		if w := ct.do(http.MethodPost, "/api/clips", body); w.Code != status {
			t.Errorf("%s: %d %s, want %d", body, w.Code, w.Body, status)
		}
	}
	// Signed out.
	req := httptest.NewRequest(http.MethodPost, "/api/clips", strings.NewReader(`{"broadcast":"alice.hang","recording":"`+rec+`","duration_ms":5000}`))
	req.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	ct.mux.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Errorf("signed out: %d", w.Code)
	}
	if w := ct.do(http.MethodGet, "/api/clips/AAAAAAAAAAAA", ""); w.Code != http.StatusNotFound {
		t.Errorf("unknown: %d", w.Code)
	}
}

func TestClipsALiveStream(t *testing.T) {
	ct := newClipTest(t)
	// 40 s recorded, the index written at 20 s; the newest segment just now.
	ct.now = clipStart.Add(41 * time.Second)
	clipRecording(ct.m, 10, 5, false, ct.now.Add(-time.Second))

	clip := ct.create(t, `{"broadcast":"alice.hang","duration_ms":30000}`)
	// The last 30 s: from the sync sample at 10 s to the end at 40.
	if clip.DurationMS != 30000 || !clip.StartedAt.Equal(clipStart.Add(10*time.Second)) || ct.slept != 0 {
		t.Errorf("clip = %+v, slept %d", clip, ct.slept)
	}

	// Both tracks start at 10 s, halfway into the third segment.
	for rendition, size := range map[string]int{"source": 2 * videoFragment, "audio": 4 * audioFragment} {
		w := ct.do(http.MethodGet, "/api/clips/"+clip.ID+"/"+rendition+"/index.m3u8", "")
		if want := fmt.Sprintf("#EXT-X-BYTERANGE:%d@%d\n", size, size); !strings.Contains(w.Body.String(), want) {
			t.Errorf("%s lacks %q:\n%s", rendition, want, w.Body)
		}
	}

	// A viewer 1 s behind the newest stored frame: the clip waits for that moment to be stored,
	// and ends there.
	at := clipStart.Add(41 * time.Second).UnixMilli()
	ct.c.sleep = func(context.Context, time.Duration) error {
		ct.slept++
		ct.now = ct.now.Add(time.Second)
		if ct.slept == 3 {
			clipRecording(ct.m, 11, 5, false, ct.now)
		}
		return nil
	}
	clip = ct.create(t, fmt.Sprintf(`{"broadcast":"alice.hang","duration_ms":20000,"at_ms":%d}`, at))
	// From the sync sample at 20 s.
	if ct.slept != 3 || clip.DurationMS != 21000 || !clip.StartedAt.Equal(clipStart.Add(20*time.Second)) {
		t.Errorf("clip = %+v, slept %d", clip, ct.slept)
	}
	w := ct.do(http.MethodGet, "/api/clips/"+clip.ID+"/360p/index.m3u8", "")
	if !strings.Contains(w.Body.String(), "/000011.m4s\n") {
		t.Errorf("360p:\n%s", w.Body)
	}

	if w := ct.do(http.MethodPost, "/api/clips", `{"broadcast":"alice.hang","duration_ms":31000}`); w.Code != http.StatusBadRequest {
		t.Errorf("31 s: %d", w.Code)
	}
	// The recorder stopped a minute ago.
	ct.now = ct.now.Add(time.Minute)
	if w := ct.do(http.MethodPost, "/api/clips", `{"broadcast":"alice.hang","duration_ms":30000}`); w.Code != http.StatusConflict {
		t.Errorf("not recording: %d %s", w.Code, w.Body)
	}
	if w := ct.do(http.MethodPost, "/api/clips", `{"broadcast":"bob.hang","duration_ms":30000}`); w.Code != http.StatusConflict {
		t.Errorf("never recorded: %d %s", w.Code, w.Body)
	}
}

func TestClipsGoWithTheirRecording(t *testing.T) {
	ct := newClipTest(t)
	clipRecording(ct.m, 4, 4, true, clipStart.Add(20*time.Second))
	opened := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":0,"duration_ms":5000}`)
	swept := ct.create(t, `{"broadcast":"alice.hang","recording":"`+rec+`","start_ms":5000,"duration_ms":5000}`)
	ctx := context.Background()
	if err := ct.c.Sweep(ctx, 10); err != nil {
		t.Fatal(err)
	}

	// The lifecycle rule deletes the recording.
	for key := range ct.m.objects {
		if strings.HasPrefix(key, "rec/alice.hang/"+rec+"/") {
			delete(ct.m.objects, key)
		}
	}
	// Checked within the hour: still served, though it no longer plays.
	if w := ct.do(http.MethodGet, "/api/clips/"+opened.ID, ""); w.Code != http.StatusOK {
		t.Errorf("checked just now: %d", w.Code)
	}
	// Opened later: checked, and gone.
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET checked_at = $1", ct.now.Add(-2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/clips/" + opened.ID, "/api/clips/" + opened.ID, opened.Playlist, "/api/clips/" + opened.ID + "/source/index.m3u8"} {
		if w := ct.do(http.MethodGet, path, ""); w.Code != http.StatusGone {
			t.Errorf("%s: %d %s", path, w.Code, w.Body)
		}
	}
	// The other is found by the sweep, once a day has passed since its check.
	if err := ct.c.Sweep(ctx, 10); err != nil {
		t.Fatal(err)
	}
	if w := ct.do(http.MethodGet, swept.Playlist, ""); w.Code != http.StatusOK {
		t.Errorf("swept too early: %d", w.Code)
	}
	ct.now = ct.now.Add(25 * time.Hour)
	if err := ct.c.Sweep(ctx, 10); err != nil {
		t.Fatal(err)
	}
	if w := ct.do(http.MethodGet, swept.Playlist, ""); w.Code != http.StatusGone {
		t.Errorf("after the sweep: %d", w.Code)
	}
	// Rows of gone clips are deleted after 30 days.
	ct.now = ct.now.Add(31 * 24 * time.Hour)
	if _, err := ct.pool.Exec(ctx, "UPDATE clips SET gone_at = $1", ct.now.Add(-31*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := ct.c.Sweep(ctx, 10); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := ct.pool.QueryRow(ctx, "SELECT count(*) FROM clips").Scan(&left); err != nil || left != 0 {
		t.Errorf("rows left: %d %v", left, err)
	}
}

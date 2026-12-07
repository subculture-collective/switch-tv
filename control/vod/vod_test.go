package vod

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/subculture-collective/zaal/control/internal/s3"
)

// memStore is a bucket in memory.
type memStore struct {
	objects  map[string][]byte
	modified map[string]time.Time
	// meta holds objects' x-amz-meta-* headers.
	meta  map[string]http.Header
	gets  int
	heads int
}

func (m *memStore) Head(_ context.Context, key string) (http.Header, error) {
	m.heads++
	if _, ok := m.objects[key]; !ok {
		return nil, s3.ErrNotFound
	}
	header := m.meta[key].Clone()
	if header == nil {
		header = http.Header{}
	}
	if at, ok := m.modified[key]; ok {
		header.Set("Last-Modified", at.UTC().Format(http.TimeFormat))
	}
	return header, nil
}

func (m *memStore) Get(_ context.Context, key string, header http.Header) (*http.Response, error) {
	m.gets++
	data, ok := m.objects[key]
	if !ok {
		return nil, s3.ErrNotFound
	}
	resp := &http.Response{StatusCode: http.StatusOK, Header: http.Header{}}
	if rng := header.Get("Range"); rng == "bytes=0-1" {
		data = data[:2]
		resp.StatusCode = http.StatusPartialContent
		resp.Header.Set("Content-Range", "bytes 0-1/*")
	}
	if at, ok := m.modified[key]; ok {
		resp.Header.Set("Last-Modified", at.UTC().Format(http.TimeFormat))
	}
	resp.Body = io.NopCloser(bytes.NewReader(data))
	return resp, nil
}

func (m *memStore) ReadAll(ctx context.Context, key string, _ int64) ([]byte, http.Header, error) {
	resp, err := m.Get(ctx, key, nil)
	if err != nil {
		return nil, nil, err
	}
	data, _ := io.ReadAll(resp.Body)
	return data, resp.Header, nil
}

func (m *memStore) Folders(_ context.Context, prefix string) ([]string, error) {
	var names []string
	for key := range m.objects {
		if rest, ok := strings.CutPrefix(key, prefix); ok {
			if name, _, ok := strings.Cut(rest, "/"); ok && !slices.Contains(names, name) {
				names = append(names, name)
			}
		}
	}
	slices.Sort(names)
	return names, nil
}

func box(kind string, parts ...[]byte) []byte {
	body := bytes.Join(parts, nil)
	out := binary.BigEndian.AppendUint32(nil, uint32(8+len(body)))
	return append(append(out, kind...), body...)
}

// initSegment is a moov holding one sample entry.
func initSegment(entry []byte) []byte {
	stsd := box("stsd", []byte{0, 0, 0, 0, 0, 0, 0, 1}, entry)
	return append(box("ftyp", []byte("iso6")), box("moov", box("trak", box("mdia", box("minf", box("stbl", stsd)))))...)
}

func videoInit(width, height uint16) []byte {
	entry := make([]byte, 78)
	binary.BigEndian.PutUint16(entry[24:], width)
	binary.BigEndian.PutUint16(entry[26:], height)
	return initSegment(box("avc1", entry, box("avcC", []byte{1, 0x64, 0x00, 0x1f, 0xff})))
}

func audioInit() []byte {
	decoderConfig := append([]byte{0x40, 0x15}, make([]byte, 11)...)
	decoderConfig = append(append([]byte{4, byte(len(decoderConfig) + 4)}, decoderConfig...), 5, 2, 0x11, 0x90)
	es := append([]byte{3, byte(3 + len(decoderConfig)), 0, 1, 0}, decoderConfig...)
	return initSegment(box("mp4a", make([]byte, 28), box("esds", []byte{0, 0, 0, 0}, es)))
}

func TestReadsInitSegments(t *testing.T) {
	if got := readInit(videoInit(1280, 720)); got != (track{codec: "avc1.64001f", width: 1280, height: 720}) {
		t.Errorf("video = %+v", got)
	}
	if got := readInit(audioInit()); got != (track{codec: "mp4a.40.2"}) {
		t.Errorf("audio = %+v", got)
	}
	for _, junk := range [][]byte{nil, []byte("not an mp4"), box("moov", []byte{0, 0, 0, 99})} {
		if got := readInit(junk); got != (track{}) {
			t.Errorf("junk = %+v", got)
		}
	}
}

const rec = "20261205T211135.123456Z"

func at(s string) *time.Time {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		panic(err)
	}
	return &t
}

// recorded writes a recording of three 4 s segments per rendition, the last
// two 2 s apart, as a restart leaves them.
func recorded(m *memStore, prefix, stream string, ended bool) {
	base := prefix + stream + "/" + rec + "/"
	for _, r := range []struct {
		name, kind string
		timescale  int64
		init       []byte
	}{
		{"source", "video", 90000, videoInit(1280, 720)},
		{"360p", "video", 90000, videoInit(640, 360)},
		{"audio", "audio", 48000, audioInit()},
	} {
		ts := r.timescale
		segments := []Segment{
			{URI: "000001.m4s", Init: "init-aa.mp4", Timescale: ts, Start: 0, Duration: 4 * ts, Capture: at("2026-12-05T21:11:35.5Z"), Bytes: 1_000_000},
			{URI: "000002.m4s", Init: "init-aa.mp4", Timescale: ts, Start: 4 * ts, Duration: 4 * ts, Capture: at("2026-12-05T21:11:39.5Z"), Bytes: 2_000_000},
			{URI: "000003.m4s", Init: "init-aa.mp4", Timescale: ts, Start: 10 * ts, Duration: 3 * ts, Capture: at("2026-12-05T21:11:45.5Z"), Bytes: 600_000},
		}
		index, _ := json.Marshal(Index{Broadcast: stream, Track: r.name, Kind: r.kind, Segments: segments, Ended: ended})
		m.objects[base+r.name+"/index.json"] = index
		m.objects[base+r.name+"/init-aa.mp4"] = r.init
		for _, s := range segments {
			m.objects[base+r.name+"/"+s.URI] = []byte("media " + r.name + " " + s.URI)
		}
	}
}

func serve(h *Handler, path string, header http.Header) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	h.Routes(mux)
	req := httptest.NewRequest(http.MethodGet, path, nil)
	for k, v := range header {
		req.Header[k] = v
	}
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	return w
}

func newTest(t *testing.T) (*memStore, *Handler) {
	t.Helper()
	m := &memStore{objects: map[string][]byte{}, modified: map[string]time.Time{}, meta: map[string]http.Header{}}
	h := New(m, "rec/", func(*http.Request) string { return "192.0.2.1" })
	return m, h
}

func TestListsFinishedRecordings(t *testing.T) {
	m, h := newTest(t)
	recorded(m, "rec/", "alice.hang", true)
	// Still live: not listed.
	m.objects["rec/alice.hang/20261206T000000Z/source/index.json"] = []byte(`{"kind":"video","segments":[{"uri":"000001.m4s","init":"init-aa.mp4","timescale":1,"start":0,"duration":4,"capture":null,"bytes":1}],"ended":false}`)
	m.modified["rec/alice.hang/20261206T000000Z/source/index.json"] = time.Now()
	// Never ended, but its recorder stopped long ago: listed.
	m.objects["rec/alice.hang/20261204T000000Z/source/index.json"] = []byte(`{"kind":"video","segments":[{"uri":"000001.m4s","init":"init-aa.mp4","timescale":1,"start":0,"duration":4,"capture":null,"bytes":1}],"ended":false}`)
	m.modified["rec/alice.hang/20261204T000000Z/source/index.json"] = time.Now().Add(-time.Hour)
	// Another stream's, and a folder that is no recording.
	recorded(m, "rec/", "bob.hang", true)
	m.objects["rec/alice.hang/notes/source/index.json"] = []byte(`{}`)

	w := serve(h, "/api/vods?broadcast=alice.hang", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	var got struct{ Recordings []Recording }
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Recordings) != 2 {
		t.Fatalf("recordings = %+v", got.Recordings)
	}
	first := got.Recordings[0]
	// 4 + 6 (to the next segment's start) + 3 s.
	if first.ID != rec || first.DurationMS != 13_000 || !first.StartedAt.Equal(*at("2026-12-05T21:11:35.5Z")) ||
		first.Playlist != "/api/vods/alice.hang/"+rec+"/index.m3u8" {
		t.Errorf("newest = %+v", first)
	}
	if second := got.Recordings[1]; second.ID != "20261204T000000Z" || second.StartedAt != nil || second.DurationMS != 4000 {
		t.Errorf("older = %+v", second)
	}

	for _, bad := range []string{"", "Alice.hang", "a/b", "..hang"} {
		if w := serve(h, "/api/vods?broadcast="+bad, nil); w.Code != http.StatusBadRequest {
			t.Errorf("broadcast %q: status %d", bad, w.Code)
		}
	}
}

func TestServesPlaylists(t *testing.T) {
	m, h := newTest(t)
	recorded(m, "rec/", "alice.hang", true)

	w := serve(h, "/api/vods/alice.hang/"+rec+"/index.m3u8", nil)
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "application/vnd.apple.mpegurl" {
		t.Fatalf("multivariant: %d %v", w.Code, w.Header())
	}
	// Each rendition peaks at 4 Mbit/s (2 MB in 4 s) and averages 2.6 (3.6 MB in
	// 11 s); a variant adds the sound.
	want := `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=8000000,AVERAGE-BANDWIDTH=5236364,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720,NAME="source",AUDIO="audio"
source/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=8000000,AVERAGE-BANDWIDTH=5236364,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=640x360,NAME="360p",AUDIO="audio"
360p/index.m3u8
`
	if w.Body.String() != want {
		t.Errorf("multivariant:\n%s\nwant:\n%s", w.Body, want)
	}

	w = serve(h, "/api/vods/alice.hang/"+rec+"/source/index.m3u8", nil)
	want = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MAP:URI="init-aa.mp4"
#EXT-X-PROGRAM-DATE-TIME:2026-12-05T21:11:35.500Z
#EXTINF:4.00000,
000001.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-12-05T21:11:39.500Z
#EXTINF:6.00000,
000002.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-12-05T21:11:45.500Z
#EXTINF:3.00000,
000003.m4s
#EXT-X-ENDLIST
`
	if w.Code != http.StatusOK || w.Body.String() != want {
		t.Errorf("media playlist %d:\n%s\nwant:\n%s", w.Code, w.Body, want)
	}

	// Read once, then from memory.
	gets := m.gets
	serve(h, "/api/vods/alice.hang/"+rec+"/index.m3u8", nil)
	if m.gets != gets {
		t.Errorf("a second multivariant read the bucket %d times", m.gets-gets)
	}
}

func TestRefusesUnknown(t *testing.T) {
	m, h := newTest(t)
	recorded(m, "rec/", "alice.hang", false)
	for _, path := range []string{
		"/api/vods/bob.hang/" + rec + "/index.m3u8",
		"/api/vods/alice.hang/latest/index.m3u8",
		"/api/vods/alice.hang/" + rec + "/source/index.json",
		"/api/vods/alice.hang/" + rec + "/source/..%2F..%2Fx.m4s",
		"/api/vods/alice.hang/" + rec + "/source/999999.m4s",
	} {
		if w := serve(h, path, nil); w.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", path, w.Code)
		}
	}
}

func TestProxiesSegments(t *testing.T) {
	m, h := newTest(t)
	recorded(m, "rec/", "alice.hang", true)
	w := serve(h, "/api/vods/alice.hang/"+rec+"/360p/000002.m4s", nil)
	if w.Code != http.StatusOK || w.Body.String() != "media 360p 000002.m4s" ||
		w.Header().Get("Content-Type") != "video/iso.segment" || !strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("segment: %d %q %v", w.Code, w.Body, w.Header())
	}
	w = serve(h, "/api/vods/alice.hang/"+rec+"/source/init-aa.mp4", http.Header{"Range": {"bytes=0-1"}})
	if w.Code != http.StatusPartialContent || w.Body.Len() != 2 || w.Header().Get("Content-Type") != "video/mp4" ||
		w.Header().Get("Content-Range") != "bytes 0-1/*" {
		t.Errorf("init range: %d %q %v", w.Code, w.Body, w.Header())
	}
}

func TestUnconfigured(t *testing.T) {
	h := New(nil, "", func(*http.Request) string { return "" })
	if w := serve(h, "/api/vods?broadcast=alice.hang", nil); w.Code != http.StatusServiceUnavailable {
		t.Errorf("status %d", w.Code)
	}
}

// newLiveTest is a recording of segments 4 s segments, the index written after
// the first indexed, the newest written a second ago.
func newLiveTest(t *testing.T, segments, indexed int) (*memStore, *Handler, *time.Time) {
	t.Helper()
	m, h := newTest(t)
	now := clipStart.Add(time.Duration(4*segments+1) * time.Second)
	h.now = func() time.Time { return now }
	clipRecording(m, segments, indexed, false, now.Add(-time.Second))
	return m, h, &now
}

func TestServesALiveRecordingAsAnEventPlaylist(t *testing.T) {
	m, h, now := newLiveTest(t, 10, 5)

	w := serve(h, "/api/vods/alice.hang/"+rec+"/source/index.m3u8", nil)
	body := w.Body.String()
	// All ten segments, five of them known only from their metadata.
	if w.Code != http.StatusOK || !strings.Contains(body, "#EXT-X-PLAYLIST-TYPE:EVENT\n") ||
		strings.Contains(body, "ENDLIST") || strings.Count(body, "#EXTINF:4.00000,\n") != 10 ||
		!strings.Contains(body, "#EXT-X-PROGRAM-DATE-TIME:2026-12-05T21:00:36.000Z\n#EXTINF:4.00000,\n000010.m4s\n") ||
		w.Header().Get("Cache-Control") != "public, max-age=1" {
		t.Errorf("playlist %d %v:\n%s", w.Code, w.Header(), body)
	}
	if w := serve(h, "/api/vods/alice.hang/"+rec+"/index.m3u8", nil); w.Code != http.StatusOK ||
		!strings.Contains(w.Body.String(), "source/index.m3u8") || !strings.Contains(w.Body.String(), "audio/index.m3u8") ||
		w.Header().Get("Cache-Control") != "public, max-age=1" {
		t.Errorf("multivariant %d %v:\n%s", w.Code, w.Header(), w.Body)
	}
	// A segment the index does not list yet plays.
	if w := serve(h, "/api/vods/alice.hang/"+rec+"/source/000010.m4s", nil); w.Code != http.StatusOK || w.Body.String() == "" {
		t.Errorf("segment: %d", w.Code)
	}

	// A reload at once asks the bucket nothing.
	heads, gets := m.heads, m.gets
	serve(h, "/api/vods/alice.hang/"+rec+"/source/index.m3u8", nil)
	if m.heads != heads || m.gets != gets {
		t.Errorf("a reload read the bucket: %d HEADs, %d GETs", m.heads-heads, m.gets-gets)
	}

	// Two segments later, a reload asks about those two and the one after, and
	// does not read the index again.
	*now = now.Add(8 * time.Second)
	clipRecording(m, 12, 5, false, now.Add(-time.Second))
	heads, gets = m.heads, m.gets
	w = serve(h, "/api/vods/alice.hang/"+rec+"/source/index.m3u8", nil)
	if got := strings.Count(w.Body.String(), "#EXTINF"); got != 12 || strings.Contains(w.Body.String(), "ENDLIST") {
		t.Errorf("grown playlist has %d segments:\n%s", got, w.Body)
	}
	if m.heads-heads != 3 || m.gets != gets {
		t.Errorf("a reload made %d HEADs and %d GETs, want 3 and 0", m.heads-heads, m.gets-gets)
	}
}

func TestListsALiveRecordingOnRequest(t *testing.T) {
	m, h, now := newLiveTest(t, 10, 5)
	recorded(m, "rec/", "bob.hang", true)
	list := func(query string) []Recording {
		t.Helper()
		w := serve(h, "/api/vods?broadcast=alice.hang"+query, nil)
		var got struct{ Recordings []Recording }
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("list %q: %d %s", query, w.Code, w.Body)
		}
		return got.Recordings
	}
	if got := list(""); len(got) != 0 {
		t.Errorf("without live: %+v", got)
	}
	got := list("&live=1")
	if len(got) != 1 || got[0].ID != rec || !got[0].Live || got[0].DurationMS != 40_000 ||
		!got[0].StartedAt.Equal(clipStart) || got[0].Playlist != "/api/vods/alice.hang/"+rec+"/index.m3u8" {
		t.Errorf("live: %+v", got)
	}
	if w := serve(h, "/api/vods?broadcast=alice.hang&live=1", nil); !strings.Contains(w.Body.String(), `"live":true`) {
		t.Errorf("body %s", w.Body)
	}

	// The recorder stops, and the index gets no more writes: not live any more,
	// though its playlist stays until the recording counts as finished.
	*now = now.Add(time.Minute)
	if got := list("&live=1"); len(got) != 0 {
		t.Errorf("stopped: %+v", got)
	}
	if w := serve(h, "/api/vods/alice.hang/"+rec+"/source/index.m3u8", nil); w.Code != http.StatusOK || strings.Contains(w.Body.String(), "ENDLIST") {
		t.Errorf("stopped playlist: %d", w.Code)
	}

	// It ends: a finished recording is listed with or without live, and its
	// playlist is a VOD one.
	*now = now.Add(time.Minute)
	clipRecording(m, 10, 10, true, *now)
	*now = now.Add(liveTTL + time.Second)
	for _, query := range []string{"", "&live=1"} {
		got := list(query)
		if len(got) != 1 || got[0].Live || got[0].DurationMS != 40_000 {
			t.Errorf("ended, %q: %+v", query, got)
		}
	}
	w := serve(h, "/api/vods/alice.hang/"+rec+"/source/index.m3u8", nil)
	if !strings.Contains(w.Body.String(), "#EXT-X-PLAYLIST-TYPE:VOD\n") || !strings.HasSuffix(w.Body.String(), "#EXT-X-ENDLIST\n") ||
		w.Header().Get("Cache-Control") != "public, max-age=300" {
		t.Errorf("ended playlist:\n%s", w.Body)
	}
}

func TestServesARecordingBeforeItsFirstIndex(t *testing.T) {
	m, h, _ := newLiveTest(t, 3, 0)
	for _, name := range []string{"source", "360p", "audio"} {
		delete(m.objects, "rec/alice.hang/"+rec+"/"+name+"/index.json")
	}
	w := serve(h, "/api/vods/alice.hang/"+rec+"/audio/index.m3u8", nil)
	if w.Code != http.StatusOK || strings.Count(w.Body.String(), "#EXTINF") != 3 {
		t.Errorf("audio: %d\n%s", w.Code, w.Body)
	}
	if w := serve(h, "/api/vods?broadcast=alice.hang&live=1", nil); !strings.Contains(w.Body.String(), `"live":true`) {
		t.Errorf("list: %s", w.Body)
	}
	// A recording that has no folder is not looked for in the bucket.
	heads := m.heads
	if w := serve(h, "/api/vods/alice.hang/20261201T000000Z/source/index.m3u8", nil); w.Code != http.StatusNotFound || m.heads != heads {
		t.Errorf("unknown recording: %d, %d HEADs", w.Code, m.heads-heads)
	}
}

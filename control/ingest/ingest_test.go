package ingest

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
)

// keys is an Authorizer with fixed answers.
type keys map[string]string

func (k keys) Authorize(_ context.Context, key string) (*Grant, error) {
	if key == "down" {
		return nil, errors.New("connection refused")
	}
	if b, ok := k[key]; ok {
		return &Grant{Name: "alice", Broadcast: b}, nil
	}
	return nil, ErrDenied
}

var testKeys = keys{"alice-key": "alice.hang", "bob-key": "bob.hang"}

func TestControlAuthorize(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		switch {
		case r.URL.Path != "/internal/ingest/authorize" || r.Header.Get("Content-Type") != "application/json":
			w.WriteHeader(http.StatusNotFound)
		case strings.Contains(string(body), `"good"`):
			_, _ = w.Write([]byte(`{"user_id":"u1","name":"Alice","broadcast":"alice.hang"}`))
		case strings.Contains(string(body), `"broken"`):
			w.WriteHeader(http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	defer server.Close()
	c := &Control{URL: server.URL}

	if g, err := c.Authorize(t.Context(), "good"); err != nil || g.Broadcast != "alice.hang" || g.UserID != "u1" {
		t.Fatalf("good key: %v %v", g, err)
	}
	for _, key := range []string{"", "bad"} {
		if _, err := c.Authorize(t.Context(), key); !errors.Is(err, ErrDenied) {
			t.Fatalf("key %q: %v, want ErrDenied", key, err)
		}
	}
	if _, err := c.Authorize(t.Context(), "broken"); err == nil || errors.Is(err, ErrDenied) {
		t.Fatalf("server error: %v, want an error other than ErrDenied", err)
	}
}

func TestWHIP(t *testing.T) {
	var (
		mu   sync.Mutex
		seen []*http.Request
	)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Clone(context.Background()))
		mu.Unlock()
		w.Header().Set("Access-Control-Allow-Origin", "*")
		if r.Method == http.MethodPost {
			w.Header().Set("Location", r.URL.Path+"/3f1b8c8e-1d7e-4c1e-9d55-6a1d1f6f0b4a")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte("v=0\r\n"))
		}
	}))
	defer backend.Close()
	target, _ := url.Parse(backend.URL)
	gateway := httptest.NewServer(NewWHIPProxy("alice.hang", target, testKeys, []string{"http://web.test"}))
	defer gateway.Close()
	before := admissions("whip")

	send := func(method, path, key string, headers ...string) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(method, gateway.URL+path, strings.NewReader("v=0\r\n"))
		req.Header.Set("Content-Type", "application/sdp")
		if key != "" {
			req.Header.Set("Authorization", "Bearer "+key)
		}
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		return resp
	}
	backendSaw := func() int {
		mu.Lock()
		defer mu.Unlock()
		return len(seen)
	}

	for _, c := range []struct {
		what, key string
		status    int
	}{
		{"no key", "", http.StatusUnauthorized},
		{"unknown key", "nope", http.StatusUnauthorized},
		{"another channel's key", "bob-key", http.StatusForbidden},
		{"control plane down", "down", http.StatusServiceUnavailable},
	} {
		if resp := send(http.MethodPost, "/alice.hang", c.key); resp.StatusCode != c.status {
			t.Fatalf("%s: %d, want %d", c.what, resp.StatusCode, c.status)
		}
	}
	if n := backendSaw(); n != 0 {
		t.Fatalf("refused offers reached the listener %d times", n)
	}
	checkAdmissions(t, "whip", before, map[string]float64{"unauthorized": 2, "forbidden": 1, "unavailable": 1})

	resp := send(http.MethodPost, "/alice.hang", "alice-key", "Origin", "http://web.test")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("valid key: %d", resp.StatusCode)
	}
	location := resp.Header.Get("Location")
	if !strings.HasPrefix(location, "/alice.hang/") {
		t.Fatalf("Location = %q", location)
	}
	if got := resp.Header.Values("Access-Control-Allow-Origin"); len(got) != 1 || got[0] != "http://web.test" {
		t.Fatalf("Access-Control-Allow-Origin = %q", got)
	}
	if resp.Header.Get("Access-Control-Expose-Headers") != "Location" {
		t.Fatal("Location is not exposed to the browser")
	}
	mu.Lock()
	sent := seen[0].Header.Get("Authorization")
	mu.Unlock()
	if got := sent; got != "" {
		t.Fatalf("the listener saw Authorization %q", got)
	}

	// The session URL is enough to end the session, as OBS and browsers do.
	if resp := send(http.MethodDelete, location, ""); resp.StatusCode != http.StatusOK || backendSaw() != 2 {
		t.Fatalf("DELETE: %d, listener saw %d requests", resp.StatusCode, backendSaw())
	}

	// A browser may send Authorization once the preflight allows it.
	resp = send(http.MethodOptions, "/alice.hang", "", "Origin", "http://web.test", "Access-Control-Request-Headers", "authorization,content-type")
	if resp.StatusCode != http.StatusNoContent || !strings.Contains(resp.Header.Get("Access-Control-Allow-Headers"), "Authorization") {
		t.Fatalf("preflight: %d %v", resp.StatusCode, resp.Header)
	}
	resp = send(http.MethodOptions, "/alice.hang", "", "Origin", "http://evil.test")
	if resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("preflight allowed an unlisted origin")
	}
}

// handshake builds an SRT handshake from caller socket id 0x11223344.
func handshake(version uint32, shake uint32, exts ...[]byte) []byte {
	p := make([]byte, hsExtensions)
	binary.BigEndian.PutUint16(p, 0x8000)
	binary.BigEndian.PutUint32(p[hsVersion:], version)
	binary.BigEndian.PutUint32(p[hsType:], shake)
	binary.BigEndian.PutUint32(p[hsSocketID:], 0x11223344)
	if len(exts) > 0 {
		binary.BigEndian.PutUint16(p[hsExtFlags:], 0x0001|extFlagConfig)
	}
	for _, e := range exts {
		p = append(p, e...)
	}
	return p
}

// extension builds a handshake extension; content is padded to whole words.
func extension(kind uint16, content []byte) []byte {
	padded := make([]byte, (len(content)+3)/4*4)
	copy(padded, content)
	e := binary.BigEndian.AppendUint16(nil, kind)
	e = binary.BigEndian.AppendUint16(e, uint16(len(padded)/4))
	return append(e, padded...)
}

func sid(id string) []byte {
	padded := make([]byte, (len(id)+3)/4*4)
	copy(padded, id)
	return extension(extStreamID, swapWords(padded))
}

func TestStreamIDEncoding(t *testing.T) {
	// SRT writes "abcde" as the words "dcba" and "\0\0\0e".
	if got := sid("abcde")[4:]; string(got) != "dcba\x00\x00\x00e" {
		t.Fatalf("wire form = %q", got)
	}
	hsreq := extension(1, make([]byte, 12))
	p := handshake(5, hsConclusion, hsreq, sid("a-secret-key"))
	id, rest, ok := streamID(p)
	if !ok || id != "a-secret-key" || !bytes.Equal(rest, handshake(5, hsConclusion, hsreq)) {
		t.Fatalf("streamID = %q %v %x", id, ok, rest)
	}
	id, _, ok = streamID(withStreamID(rest, "alice.hang"))
	if !ok || id != "alice.hang" {
		t.Fatalf("rewritten id = %q %v", id, ok)
	}
	if _, _, ok := streamID(handshake(5, hsConclusion, sid("x")[:6])); ok {
		t.Fatal("accepted an extension that overruns the packet")
	}
}

func TestSRT(t *testing.T) {
	backend, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = backend.Close() }()
	public, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	proxy := &SRTProxy{Broadcast: "alice.hang", Conn: public, Backend: backend.LocalAddr().(*net.UDPAddr), Auth: testKeys}
	before, bytesBefore := admissions("srt"), testutil.ToFloat64(srtBytes.WithLabelValues("alice.hang"))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go func() { _ = proxy.Serve(ctx) }()

	// The fake listener answers every packet with "ack:" and the packet.
	received := make(chan []byte, 16)
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := backend.ReadFromUDP(buf)
			if err != nil {
				return
			}
			received <- bytes.Clone(buf[:n])
			_, _ = backend.WriteToUDP(append([]byte("ack:"), buf[:n]...), from)
		}
	}()
	listenerGot := func(what string) []byte {
		t.Helper()
		select {
		case p := <-received:
			return p
		case <-time.After(2 * time.Second):
			t.Fatalf("%s: the listener got nothing", what)
		}
		return nil
	}
	listenerGotNothing := func(what string) {
		t.Helper()
		select {
		case p := <-received:
			t.Fatalf("%s: the listener got %x", what, p)
		case <-time.After(200 * time.Millisecond):
		}
	}

	caller := func() *net.UDPConn {
		c, err := net.DialUDP("udp4", nil, public.LocalAddr().(*net.UDPAddr))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		return c
	}
	reply := func(c *net.UDPConn) []byte {
		t.Helper()
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, 2048)
		n, err := c.Read(buf)
		if err != nil {
			t.Fatal(err)
		}
		return buf[:n]
	}
	data := []byte{0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'm', 'e', 'd', 'i', 'a'}
	hsreq := extension(1, make([]byte, 12))

	for _, c := range []struct {
		what, key string
		reason    uint32
	}{
		{"no stream id", "", rejectUnauthorized},
		{"unknown key", "nope", rejectUnauthorized},
		{"another channel's key", "bob-key", rejectForbidden},
		{"control plane down", "down", rejectUnavailable},
	} {
		conn := caller()
		// The induction passes, so the listener can hand out its cookie.
		induction := handshake(4, 1)
		_, _ = conn.Write(induction)
		if p := listenerGot(c.what + ": induction"); !bytes.Equal(p, induction) {
			t.Fatalf("%s: induction changed to %x", c.what, p)
		}
		if p := reply(conn); !bytes.HasPrefix(p, []byte("ack:")) {
			t.Fatalf("%s: caller got %q", c.what, p)
		}
		// Media before a key is accepted goes nowhere.
		_, _ = conn.Write(data)
		listenerGotNothing(c.what + ": early media")

		exts := [][]byte{hsreq}
		if c.key != "" {
			exts = append(exts, sid(c.key))
		}
		_, _ = conn.Write(handshake(5, hsConclusion, exts...))
		r := reply(conn)
		if !isHandshake(r) || binary.BigEndian.Uint32(r[hsType:]) != c.reason || binary.BigEndian.Uint32(r[hsDestSocket:]) != 0x11223344 {
			t.Fatalf("%s: rejection = %x", c.what, r)
		}
		listenerGotNothing(c.what + ": conclusion")
		_, _ = conn.Write(data)
		listenerGotNothing(c.what + ": media after rejection")
	}

	conn := caller()
	_, _ = conn.Write(handshake(5, hsConclusion, hsreq, sid("alice-key")))
	p := listenerGot("valid key")
	id, rest, ok := streamID(p)
	if !ok || id != "alice.hang" || !bytes.HasPrefix(rest, handshake(5, hsConclusion, hsreq)) {
		t.Fatalf("the listener got stream id %q, packet %x", id, p)
	}
	if bytes.Contains(p, sid("alice-key")[4:]) {
		t.Fatal("the key reached the listener")
	}
	_, _ = conn.Write(data)
	if p := listenerGot("media"); !bytes.Equal(p, data) {
		t.Fatalf("media changed to %x", p)
	}
	checkAdmissions(t, "srt", before, map[string]float64{"allowed": 1, "unauthorized": 2, "forbidden": 1, "unavailable": 1})
	if n := testutil.ToFloat64(srtBytes.WithLabelValues("alice.hang")) - bytesBefore; n == 0 {
		t.Error("no SRT bytes counted")
	}
}

var outcomes = []string{"allowed", "unauthorized", "forbidden", "unavailable"}

// admissions reads alice.hang's admission counters for protocol, by outcome.
func admissions(protocol string) map[string]float64 {
	counts := map[string]float64{}
	for _, outcome := range outcomes {
		counts[outcome] = testutil.ToFloat64(keyChecks.WithLabelValues("alice.hang", protocol, outcome))
	}
	return counts
}

func checkAdmissions(t *testing.T, protocol string, before, want map[string]float64) {
	t.Helper()
	after := admissions(protocol)
	for _, outcome := range outcomes {
		if got := after[outcome] - before[outcome]; got != want[outcome] {
			t.Errorf("%s %s: counted %v, want %v", protocol, outcome, got, want[outcome])
		}
	}
}

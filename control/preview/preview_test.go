package preview

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/subculture-collective/zaal/control/auth"
)

// site is a web server that stands in for the public web: the handler may reach
// it, and otherwise only what it may reach in production.
type site struct {
	*http.ServeMux
	url  string
	addr netip.AddrPort
	hits atomic.Int32
}

func newSite(t *testing.T) *site {
	t.Helper()
	s := &site{ServeMux: http.NewServeMux()}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.hits.Add(1)
		s.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	s.url = server.URL
	s.addr = netip.MustParseAddrPort(server.Listener.Addr().String())
	return s
}

func (s *site) page(path, html string) {
	s.HandleFunc(path, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(html))
	})
}

func (s *site) file(path, contentType string, data []byte) {
	s.HandleFunc(path, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", contentType)
		_, _ = w.Write(data)
	})
}

// onAnyPort is publicAddress for test servers, which are not on a web port: what
// it refuses, it refuses for the address.
func onAnyPort(to netip.AddrPort) bool {
	return publicAddress(netip.AddrPortFrom(to.Addr(), 443))
}

func newHandler(s *site, resolver *net.Resolver) *Handler {
	h := New(func(r *http.Request) (*auth.User, error) {
		if id := r.Header.Get("X-Test-User"); id != "" {
			return &auth.User{ID: id}, nil
		}
		return nil, nil
	})
	h.client = newClient(func(to netip.AddrPort) bool { return to == s.addr || onAnyPort(to) }, resolver)
	return h
}

func (h *Handler) ask(t *testing.T, user, link string) (int, Preview) {
	t.Helper()
	mux := http.NewServeMux()
	h.Routes(mux)
	r := httptest.NewRequest(http.MethodGet, "/api/preview?url="+url.QueryEscape(link), nil)
	r.Header.Set("X-Test-User", user)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	var p Preview
	if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil {
		t.Fatalf("%d %s: %v", w.Code, w.Body, err)
	}
	return w.Code, p
}

func pngImage(t *testing.T, width, height int) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := png.Encode(&out, image.NewGray(image.Rect(0, 0, width, height))); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestPublicAddress(t *testing.T) {
	for address, want := range map[string]bool{
		"93.184.215.14:443": true,
		"1.1.1.1:80":        true,
		"172.32.0.1:443":    true,
		"100.128.0.1:443":   true,
		"1.1.1.1:22":        false,
		"1.1.1.1:8080":      false,
		// This machine, the LAN, the tailnet, cloud metadata and the rest.
		"0.0.0.0:80":            false,
		"127.0.0.1:80":          false,
		"127.8.9.1:443":         false,
		"10.0.0.50:443":         false,
		"172.16.0.1:443":        false,
		"172.31.255.255:443":    false,
		"192.168.1.1:80":        false,
		"100.64.0.1:443":        false,
		"100.89.86.53:443":      false,
		"100.127.255.255:443":   false,
		"169.254.169.254:80":    false,
		"192.0.0.8:80":          false,
		"198.18.0.1:80":         false,
		"224.0.0.1:80":          false,
		"240.0.0.1:80":          false,
		"255.255.255.255:80":    false,
		"[::1]:80":              false,
		"[::ffff:10.0.0.1]:80":  false,
		"[64:ff9b::a00:1]:80":   false,
		"[fd7a:115c:a1e0::]:80": false,
		"[fe80::1]:80":          false,
		"[2606:4700::1111]:443": false, // public, but IPv6
	} {
		if got := publicAddress(netip.MustParseAddrPort(address)); got != want {
			t.Errorf("publicAddress(%s) = %v, want %v", address, got, want)
		}
	}
}

// In production a link to this machine is refused, whatever it calls itself.
func TestRefusesLocalAddresses(t *testing.T) {
	s := newSite(t)
	s.page("/", "<title>secret</title>")
	port := s.addr.Port()
	h := newHandler(s, nil)
	h.client = newClient(onAnyPort, nil)
	for _, link := range []string{
		s.url,
		fmt.Sprintf("http://localhost:%d/", port),
		fmt.Sprintf("http://[::1]:%d/", port),
		fmt.Sprintf("http://[::ffff:127.0.0.1]:%d/", port),
		fmt.Sprintf("http://2130706433:%d/", port),
		fmt.Sprintf("http://0x7f.1:%d/", port),
		fmt.Sprintf("http://0:%d/", port),
	} {
		if code, p := h.ask(t, "a", link); code != http.StatusNotFound {
			t.Errorf("%s: %d %+v, want 404", link, code, p)
		}
	}
	if n := s.hits.Load(); n != 0 {
		t.Errorf("the local server got %d requests", n)
	}
}

func TestRefusesRedirectsToLocalAddresses(t *testing.T) {
	inside := newSite(t)
	inside.page("/", "<title>secret</title>")
	inside.file("/secret.png", "image/png", pngImage(t, 10, 10))
	s := newSite(t)
	s.Handle("/redirect", http.RedirectHandler(inside.url, http.StatusFound))
	s.Handle("/file", http.RedirectHandler("file:///etc/passwd", http.StatusFound))
	s.Handle("/loop", http.RedirectHandler("/loop", http.StatusFound))
	s.page("/image", fmt.Sprintf(`<title>ok</title><meta property="og:image" content="%s/secret.png">`, inside.url))
	h := newHandler(s, nil)
	for _, path := range []string{"/redirect", "/file", "/loop"} {
		if code, p := h.ask(t, "a", s.url+path); code != http.StatusNotFound {
			t.Errorf("%s: %d %+v, want 404", path, code, p)
		}
	}
	if code, p := h.ask(t, "a", s.url+"/image"); code != http.StatusOK || p.Title != "ok" || p.Image != "" {
		t.Errorf("a page with a local image: %d %+v", code, p)
	}
	if n := inside.hits.Load(); n != 0 {
		t.Errorf("the local server got %d requests", n)
	}
}

// A name that answers with another address the second time is refused then.
func TestRefusesChangedDNS(t *testing.T) {
	inside := newSite(t)
	s := newSite(t)
	var lookups atomic.Int32
	resolver := fakeDNS(t, func() netip.Addr {
		if lookups.Add(1) == 1 {
			return s.addr.Addr()
		}
		return netip.MustParseAddr("127.0.0.2")
	})
	// Both servers have the same port on different loopback addresses.
	l, err := net.Listen("tcp4", netip.AddrPortFrom(netip.MustParseAddr("127.0.0.2"), s.addr.Port()).String())
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(http.ResponseWriter, *http.Request) { inside.hits.Add(1) })}
	go func() { _ = server.Serve(l) }()
	t.Cleanup(func() { _ = server.Close() })

	name := fmt.Sprintf("http://rebind.example.com:%d", s.addr.Port())
	s.Handle("/start", http.RedirectHandler(name+"/secret", http.StatusFound))
	s.page("/secret", "<title>secret</title>")
	h := newHandler(s, resolver)
	if code, p := h.ask(t, "a", name+"/start"); code != http.StatusNotFound {
		t.Errorf("%d %+v, want 404", code, p)
	}
	if lookups.Load() < 2 || s.hits.Load() != 1 || inside.hits.Load() != 0 {
		t.Errorf("%d lookups, %d requests to the first address and %d to the second; want 2, 1 and 0",
			lookups.Load(), s.hits.Load(), inside.hits.Load())
	}
}

// fakeDNS is a resolver that answers every name with the address from answer.
func fakeDNS(t *testing.T, answer func() netip.Addr) *net.Resolver {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := conn.ReadFrom(buf)
			if err != nil {
				return
			}
			var m dnsmessage.Message
			if m.Unpack(buf[:n]) != nil || len(m.Questions) != 1 {
				continue
			}
			q := m.Questions[0]
			m.Response, m.Additionals = true, nil
			if q.Type == dnsmessage.TypeA {
				m.Answers = []dnsmessage.Resource{{
					Header: dnsmessage.ResourceHeader{Name: q.Name, Class: dnsmessage.ClassINET},
					Body:   &dnsmessage.AResource{A: answer().As4()},
				}}
			}
			if reply, err := m.Pack(); err == nil {
				_, _ = conn.WriteTo(reply, from)
			}
		}
	}()
	return &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "udp4", conn.LocalAddr().String())
	}}
}

func TestReadsPages(t *testing.T) {
	s := newSite(t)
	s.page("/og", `<html><head><title>Tab title</title>
		<meta property="og:title" content="A  title &amp; <b>more</b>">
		<meta property="og:description" content="What it is
		about"><meta property="og:image" content="/pic.png"></head>`)
	s.page("/plain", `<head><title>Just a title</title><meta name="Description" content="For search"></head>`)
	s.page("/long", "<title>"+strings.Repeat("é", 300)+"</title>")
	s.page("/empty", "<p>Nothing to show</p>")
	s.page("/bad-image", `<title>Still here</title><meta property="og:image" content="/plain">`)
	s.file("/pic.png", "image/png", pngImage(t, 1200, 600))
	s.file("/huge.png", "image/png", pngImage(t, 4000, 4000))
	s.file("/japanese", "text/html; charset=shift_jis", []byte("<title>\x93\xfa\x96{</title>"))
	s.file("/data", "application/octet-stream", []byte("<title>no</title>"))
	s.Handle("/moved", http.RedirectHandler("/plain", http.StatusMovedPermanently))
	h := newHandler(s, nil)

	for path, want := range map[string]Preview{
		"/og":        {Title: "A title & <b>more</b>", Description: "What it is about"},
		"/plain":     {Title: "Just a title", Description: "For search"},
		"/plain#top": {Title: "Just a title", Description: "For search"},
		"/moved":     {Title: "Just a title", Description: "For search"},
		"/long":      {Title: strings.Repeat("é", maxTitle-1) + "…"},
		"/bad-image": {Title: "Still here"},
		"/japanese":  {Title: "日本"},
		"/pic.png":   {},
	} {
		code, got := h.ask(t, "a", s.url+path)
		withImage := path == "/og" || path == "/pic.png"
		if (got.Image != "") != withImage {
			t.Errorf("%s: image %.40q, want one: %v", path, got.Image, withImage)
		}
		want.Site, got.Image = "127.0.0.1", ""
		if code != http.StatusOK || got != want {
			t.Errorf("%s: %d %+v, want %+v", path, code, got, want)
		}
	}
	for _, path := range []string{"/empty", "/data", "/huge.png", "/missing"} {
		if code, p := h.ask(t, "a", s.url+path); code != http.StatusNotFound {
			t.Errorf("%s: %d %+v, want 404", path, code, p)
		}
	}
}

func TestImagesAreMadeSmallAndAnew(t *testing.T) {
	s := newSite(t)
	s.file("/pic.png", "image/png", append(pngImage(t, 1200, 600), "<script>trailing</script>"...))
	_, p := newHandler(s, nil).ask(t, "a", s.url+"/pic.png")
	data, ok := strings.CutPrefix(p.Image, "data:image/jpeg;base64,")
	raw, err := base64.StdEncoding.DecodeString(data)
	if !ok || err != nil {
		t.Fatalf("image %.40q: %v", p.Image, err)
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width != 480 || cfg.Height != 240 {
		t.Errorf("%d by %d, %v; want 480 by 240", cfg.Width, cfg.Height, err)
	}
	if bytes.Contains(raw, []byte("script")) {
		t.Error("the site's own bytes were passed on")
	}
}

func TestLimitsResponses(t *testing.T) {
	s := newSite(t)
	filler := bytes.Repeat([]byte(" "), maxBytes)
	s.page("/late", string(filler)+"<title>too late</title>")
	s.HandleFunc("/bomb", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Content-Encoding", "gzip")
		z := gzip.NewWriter(w)
		_, _ = z.Write(filler)
		_, _ = z.Write([]byte("<title>too late</title>"))
		_ = z.Close()
	})
	s.file("/heavy.png", "image/png", append(pngImage(t, 10, 10), filler...))
	h := newHandler(s, nil)
	for _, path := range []string{"/late", "/bomb", "/heavy.png"} {
		if code, p := h.ask(t, "a", s.url+path); code != http.StatusNotFound {
			t.Errorf("%s: %d %+v, want 404", path, code, p)
		}
	}
}

func TestGivesUpOnSlowSites(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	s.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<p>"))
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
	})
	start := time.Now()
	code, _ := newHandler(s, nil).ask(t, "a", s.url)
	if took := time.Since(start); code != http.StatusNotFound || took > fetchTimeout+2*time.Second {
		t.Errorf("%d after %v, want 404 after %v", code, took, fetchTimeout)
	}
}

func TestCachesForAnHour(t *testing.T) {
	s := newSite(t)
	s.page("/", "<title>Here</title>")
	h := newHandler(s, nil)
	now := time.Unix(1_000_000, 0)
	h.now = func() time.Time { return now }
	for i, step := range []struct {
		later time.Duration
		hits  int32
	}{{0, 1}, {59 * time.Minute, 1}, {time.Minute, 2}} {
		now = now.Add(step.later)
		if code, p := h.ask(t, "a", s.url); code != http.StatusOK || p.Title != "Here" {
			t.Fatalf("%d %+v", code, p)
		}
		if got := s.hits.Load(); got != step.hits {
			t.Errorf("step %d: %d fetches, want %d", i, got, step.hits)
		}
	}
	for i := range cacheSize + 10 {
		h.remember(fmt.Sprint(i), cached{nil, now.Add(time.Hour)})
	}
	if len(h.cache) != cacheSize {
		t.Errorf("%d links cached, want %d", len(h.cache), cacheSize)
	}
}

func TestWhoMayAsk(t *testing.T) {
	s := newSite(t)
	s.page("/", "<title>Here</title>")
	h := newHandler(s, nil)
	now := time.Unix(1_000_000, 0)
	h.now = func() time.Time { return now }
	if code, _ := h.ask(t, "", s.url); code != http.StatusUnauthorized || s.hits.Load() != 0 {
		t.Errorf("signed out: %d with %d fetches, want 401 with none", code, s.hits.Load())
	}
	for _, link := range []string{
		"", "example.com", "/path", "file:///etc/passwd", "ftp://example.com", "javascript:alert(1)", "http://",
		"http://name:word@example.com", "http://example.com/" + strings.Repeat("a", maxURL),
	} {
		if code, _ := h.ask(t, "a", link); code != http.StatusBadRequest {
			t.Errorf("%.40q: %d, want 400", link, code)
		}
	}
	for range 30 {
		if code, _ := h.ask(t, "a", s.url); code != http.StatusOK {
			t.Fatalf("within the limit: %d", code)
		}
	}
	if code, _ := h.ask(t, "a", s.url); code != http.StatusTooManyRequests {
		t.Errorf("past the limit: %d, want 429", code)
	}
	if code, _ := h.ask(t, "b", s.url); code != http.StatusOK {
		t.Errorf("another viewer: %d, want 200", code)
	}
}

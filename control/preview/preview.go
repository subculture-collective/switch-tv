// Package preview serves link previews for chat: the title, description and
// image of a web page. It fetches addresses that viewers choose, so every
// connection it makes goes through publicAddress. See control/README.md.
package preview

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/subculture-collective/zaal/control/auth"
	"github.com/subculture-collective/zaal/control/internal/ratelimit"
)

const (
	// maxBytes is how much of a response is read, after decompression, and
	// maxHeaderBytes how much of its headers.
	maxBytes       = 1 << 20
	maxHeaderBytes = 64 << 10
	maxURL         = 2048
	maxRedirects   = 5
	// maxFetches is how many pages may be fetched at once, for all viewers.
	maxFetches = 16

	// fetchTimeout covers a page and its image together.
	fetchTimeout = 5 * time.Second

	// cacheFor is how long a preview is kept, failedFor how long a link
	// without one is left alone, and cacheSize how many are kept.
	cacheFor  = time.Hour
	failedFor = 5 * time.Minute
	cacheSize = 500
)

// Preview describes a web page. Its text is plain, not HTML.
type Preview struct {
	// Site is the host the link ended at, after redirects.
	Site        string `json:"site"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	// Image is a small JPEG as a data URL, so the viewer's browser contacts
	// no one else.
	Image string `json:"image,omitempty"`
}

// Handler serves previews to signed-in viewers.
type Handler struct {
	// user returns the user signed in on the request, or nil.
	user    func(*http.Request) (*auth.User, error)
	client  *http.Client
	limit   *ratelimit.Limiter
	now     func() time.Time
	flights singleflight.Group
	slots   chan struct{}

	// decoding is held while an image is decoded, the step that takes memory.
	decoding sync.Mutex

	mu    sync.Mutex
	cache map[string]cached
}

// cached is a preview, or nil for a link that has none.
type cached struct {
	preview *Preview
	until   time.Time
}

// New serves previews to the users that user finds on their requests.
func New(user func(*http.Request) (*auth.User, error)) *Handler {
	return &Handler{
		user:   user,
		client: newClient(publicAddress, nil),
		// 30 previews at once, then one every 2 seconds, per user.
		limit: ratelimit.New(2*time.Second, 30),
		now:   time.Now,
		slots: make(chan struct{}, maxFetches),
		cache: map[string]cached{},
	}
}

// Routes adds the endpoint to mux.
func (h *Handler) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/preview", h.get)
}

func (h *Handler) get(w http.ResponseWriter, r *http.Request) {
	u, err := h.user(r)
	if err != nil {
		log.Printf("preview: %v", err)
		fail(w, http.StatusInternalServerError, "something went wrong; try again")
		return
	}
	if u == nil {
		fail(w, http.StatusUnauthorized, "sign in first")
		return
	}
	target, err := parseURL(r.URL.Query().Get("url"))
	if err != nil {
		fail(w, http.StatusBadRequest, "url: need an http or https address")
		return
	}
	if ok, wait := h.limit.Allow(u.ID, h.now()); !ok {
		fail(w, http.StatusTooManyRequests, fmt.Sprintf("too many previews; wait %d s", int(math.Ceil(wait.Seconds()))))
		return
	}
	p := h.load(target)
	if p == nil {
		// Never why: the reason would let a viewer probe what controld can reach.
		fail(w, http.StatusNotFound, "this link has no preview")
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func fail(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// load returns the preview of target, or nil if it has none. Viewers who ask
// for the same link at once share one fetch.
func (h *Handler) load(target *url.URL) *Preview {
	key := target.String()
	h.mu.Lock()
	entry, ok := h.cache[key]
	h.mu.Unlock()
	if ok && h.now().Before(entry.until) {
		return entry.preview
	}
	found, _, _ := h.flights.Do(key, func() (any, error) {
		// Not the request's context, as other viewers may be waiting too.
		ctx, cancel := context.WithTimeout(context.Background(), fetchTimeout)
		defer cancel()
		select {
		case h.slots <- struct{}{}:
			defer func() { <-h.slots }()
		case <-ctx.Done():
			return (*Preview)(nil), nil
		}
		p, err := h.fetch(ctx, target)
		entry := cached{p, h.now().Add(cacheFor)}
		if err != nil {
			entry = cached{nil, h.now().Add(failedFor)}
		}
		h.remember(key, entry)
		return entry.preview, nil
	})
	return found.(*Preview)
}

// remember caches entry, and makes room for it if need be.
func (h *Handler) remember(key string, entry cached) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.cache) >= cacheSize {
		for k, old := range h.cache {
			if !h.now().Before(old.until) {
				delete(h.cache, k)
			}
		}
	}
	for k := range h.cache {
		if len(h.cache) < cacheSize {
			break
		}
		delete(h.cache, k)
	}
	h.cache[key] = entry
}

// parseURL reads a link that may be fetched. Where it leads is checked when
// it is connected to.
func parseURL(raw string) (*url.URL, error) {
	if len(raw) > maxURL {
		return nil, errors.New("too long")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, err
	}
	if err := checkURL(u); err != nil {
		return nil, err
	}
	u.Fragment = ""
	return u, nil
}

func checkURL(u *url.URL) error {
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("not http or https")
	}
	if u.Hostname() == "" || u.User != nil {
		return errors.New("need a host, and no user name")
	}
	return nil
}

// newClient makes the only HTTP client that fetches links. It connects to
// nothing that allowed refuses. A nil resolver is the system's.
func newClient(allowed func(netip.AddrPort) bool, resolver *net.Resolver) *http.Client {
	dialer := &net.Dialer{
		Resolver: resolver,
		// Runs for each connection, with the address the name resolved to, so a
		// redirect or a changed DNS answer cannot get past it.
		ControlContext: func(_ context.Context, _, address string, _ syscall.RawConn) error {
			if to, err := netip.ParseAddrPort(address); err != nil || !allowed(to) {
				return fmt.Errorf("%s is not a public web address", address)
			}
			return nil
		},
	}
	return &http.Client{
		// Proxy is left out, as a proxy would make the connection instead.
		Transport: &http.Transport{
			// IPv4 only: an IPv6 address may carry a private IPv4 one, or be a
			// LAN machine's own global one.
			DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
				return dialer.DialContext(ctx, "tcp4", address)
			},
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: maxHeaderBytes,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > maxRedirects {
				return errors.New("too many redirects")
			}
			return checkURL(req.URL)
		},
	}
}

// special are the IPv4 ranges that are not public: IANA's special-purpose
// registry, multicast and the reserved block. 100.64.0.0/10 is also the tailnet.
var special = prefixes(
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
	"172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.31.196.0/24",
	"192.52.193.0/24", "192.88.99.0/24", "192.168.0.0/16", "192.175.48.0/24",
	"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
)

func prefixes(list ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(list))
	for i, p := range list {
		out[i] = netip.MustParsePrefix(p)
	}
	return out
}

// publicAddress reports whether a link may lead to the address: a public IPv4
// address, on a web port.
func publicAddress(to netip.AddrPort) bool {
	if !to.Addr().Is4() || (to.Port() != 80 && to.Port() != 443) {
		return false
	}
	for _, p := range special {
		if p.Contains(to.Addr()) {
			return false
		}
	}
	return true
}

// siteName is the host as a card shows it.
func siteName(u *url.URL) string {
	return strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.")
}

package ingest

import (
	"net/http"
	"net/http/httputil"
	"net/url"
	"slices"
	"strings"
)

// WHIPProxy forwards WHIP requests to one `moq import webrtc` listener. A POST,
// which starts a session, needs a bearer token that may publish the broadcast;
// the token is removed before the request goes on. The session URL the listener
// returns ends in a random UUID, and holding it is enough to end the session
// with DELETE, as OBS does.
//
// Media does not pass through here: ICE and RTP go straight to the listener's
// UDP port, which accepts only peers whose offer it answered.
type WHIPProxy struct {
	broadcast string
	auth      Authorizer
	origins   []string
	proxy     *httputil.ReverseProxy
}

// NewWHIPProxy returns a proxy to the listener at backend. A nil auth lets every
// request through. origins are the browser origins allowed to publish; OBS needs
// none.
func NewWHIPProxy(broadcast string, backend *url.URL, auth Authorizer, origins []string) *WHIPProxy {
	zeroMetrics(broadcast)
	return &WHIPProxy{
		broadcast: broadcast,
		auth:      auth,
		origins:   origins,
		proxy: &httputil.ReverseProxy{
			Rewrite: func(r *httputil.ProxyRequest) {
				r.SetURL(backend)
				r.Out.Header.Del("Authorization")
			},
			// This proxy answers CORS itself: the listener allows any header, which
			// browsers do not take to include Authorization.
			ModifyResponse: func(resp *http.Response) error {
				for name := range resp.Header {
					if strings.HasPrefix(name, "Access-Control-") {
						resp.Header.Del(name)
					}
				}
				return nil
			},
			ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
				logf("%s: WHIP listener: %v", broadcast, err)
				http.Error(w, "ingest is not ready; try again", http.StatusBadGateway)
			},
		},
	}
}

func (p *WHIPProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" && slices.Contains(p.origins, origin) {
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", origin)
		h.Add("Vary", "Origin")
		h.Set("Access-Control-Expose-Headers", "Location")
		if r.Method == http.MethodOptions {
			h.Set("Access-Control-Allow-Methods", "POST, PATCH, DELETE, OPTIONS")
			h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, If-Match")
			h.Set("Access-Control-Max-Age", "600")
		}
	}
	switch r.Method {
	case http.MethodOptions:
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodPost:
		outcome := check(r.Context(), p.auth, p.broadcast, bearer(r))
		keyChecks.WithLabelValues(p.broadcast, "whip", outcome.label()).Inc()
		switch outcome {
		case allowed:
		case unauthorized:
			logf("%s: refused a WHIP offer from %s: %s", p.broadcast, r.RemoteAddr, outcome)
			w.Header().Set("WWW-Authenticate", `Bearer realm="switch-tv ingest"`)
			http.Error(w, "send your stream key as the bearer token", http.StatusUnauthorized)
			return
		case forbidden:
			logf("%s: refused a WHIP offer from %s: %s", p.broadcast, r.RemoteAddr, outcome)
			http.Error(w, "that stream key is for another channel", http.StatusForbidden)
			return
		default:
			http.Error(w, "cannot check stream keys now; try again", http.StatusServiceUnavailable)
			return
		}
	}
	p.proxy.ServeHTTP(w, r)
}

// bearer returns the token of an Authorization: Bearer header, or "".
func bearer(r *http.Request) string {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(token)
}

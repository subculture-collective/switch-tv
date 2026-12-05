// Package session gives a viewer what they need to watch one broadcast: the
// relay's URL, a short-lived token that lets them subscribe to that broadcast
// and nothing else, and the LL-HLS URL for the fallback tier.
//
// The relay checks tokens through `moq auth serve`, which verifies them against
// the public half of the key this package signs with (deploy/relay). Tokens are
// EdDSA JWTs in the claims format `moq auth sign` writes.
package session

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

// MaxTTL is the longest a viewer's token may last. The player fetches a new
// one before the old one runs out, and the relay closes a session whose token
// has expired.
const MaxTTL = 10 * time.Minute

// Signer signs relay tokens with an Ed25519 key in the JWK format that
// `moq auth generate --algorithm EdDSA` writes.
type Signer struct {
	key ed25519.PrivateKey
	kid string
	// Now is the clock; tests replace it.
	Now func() time.Time
}

type jwk struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	D   string `json:"d"`
	Kid string `json:"kid"`
}

// LoadSigner reads a private JWK file. `moq auth generate` writes the JSON
// base64url-encoded; plain JSON is accepted too.
func LoadSigner(path string) (*Signer, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	text := strings.TrimSpace(string(raw))
	data := []byte(text)
	if !strings.HasPrefix(text, "{") {
		if data, err = base64.RawURLEncoding.DecodeString(strings.TrimRight(text, "=")); err != nil {
			return nil, fmt.Errorf("%s: neither JSON nor base64url JSON", path)
		}
	}
	var k jwk
	if err := json.Unmarshal(data, &k); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if k.Kty != "OKP" || k.Crv != "Ed25519" {
		return nil, fmt.Errorf("%s: need an Ed25519 key (moq auth generate --algorithm EdDSA)", path)
	}
	seed, err := base64.RawURLEncoding.DecodeString(k.D)
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("%s: no private key; use the signing key, not public.jwk", path)
	}
	return &Signer{key: ed25519.NewKeyFromSeed(seed), kid: k.Kid, Now: time.Now}, nil
}

// Claims are what a token allows. Each entry is a broadcast path; the token
// covers that path and everything beneath it, as `moq auth sign` writes.
type Claims struct {
	Publish   []string
	Subscribe []string
	TTL       time.Duration
}

type payload struct {
	Publish   []string `json:"publish,omitempty"`
	Subscribe []string `json:"subscribe,omitempty"`
	Exp       int64    `json:"exp"`
	Iat       int64    `json:"iat"`
	// A random ID, so every viewer's token differs.
	Jti string `json:"jti"`
}

// Sign returns a token and when it expires.
func (s *Signer) Sign(c Claims) (string, time.Time, error) {
	if c.TTL <= 0 {
		return "", time.Time{}, errors.New("a token needs a positive lifetime")
	}
	now := s.Now()
	// The relay compares exp in whole seconds, so round down: never later than asked.
	exp := now.Add(c.TTL).Truncate(time.Second)
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	header, _ := json.Marshal(map[string]string{"typ": "JWT", "alg": "EdDSA", "kid": s.kid})
	body, err := json.Marshal(payload{
		Publish:   patterns(c.Publish),
		Subscribe: patterns(c.Subscribe),
		Exp:       exp.Unix(),
		Iat:       now.Unix(),
		Jti:       hex.EncodeToString(id),
	})
	if err != nil {
		return "", time.Time{}, err
	}
	signing := b64(header) + "." + b64(body)
	return signing + "." + b64(ed25519.Sign(s.key, []byte(signing))), exp, nil
}

// patterns turns broadcast paths into the relay's patterns, which name the
// path and everything beneath it.
func patterns(paths []string) []string {
	if len(paths) == 0 {
		return nil
	}
	out := make([]string, len(paths))
	for i, p := range paths {
		out[i] = p + "/**"
	}
	return out
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// Config is what the session endpoint hands out.
type Config struct {
	// RelayURL is the relay viewers connect to, such as https://relay.subcult.tv.
	RelayURL string
	// TTL is how long a viewer's token lasts, at most MaxTTL.
	TTL time.Duration
	// HLSURL is the LL-HLS playlist, with {broadcast} standing for the
	// broadcast name. Empty leaves hls_url out of the reply.
	HLSURL string
}

// Handler serves GET /api/session?broadcast=<name>.
type Handler struct {
	Signer *Signer
	Config Config
}

// Reply is the session endpoint's answer.
type Reply struct {
	Broadcast string `json:"broadcast"`
	RelayURL  string `json:"relay_url"`
	// Token lets the bearer subscribe to Broadcast and the paths beneath it,
	// such as its renditions, and nothing else. Pass it as the relay URL's
	// `jwt` query parameter.
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expires_at"`
	// Seconds from now until ExpiresAt, so a client with a wrong clock can
	// still schedule its renewal.
	ExpiresIn int64  `json:"expires_in"`
	HLSURL    string `json:"hls_url,omitempty"`
}

// A broadcast is one path segment, as auth.Broadcast and the ingest streams
// name them. A slash would let a token reach other broadcasts' paths.
var broadcastName = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,63}$`)

// ValidBroadcast reports whether name is a broadcast the endpoint signs for.
func ValidBroadcast(name string) bool {
	return broadcastName.MatchString(name) && !strings.Contains(name, "..")
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if h.Signer == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "relay sessions are not configured"})
		return
	}
	broadcast := r.URL.Query().Get("broadcast")
	if !ValidBroadcast(broadcast) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "broadcast: need a name such as alice.hang"})
		return
	}
	token, exp, err := h.Signer.Sign(Claims{Subscribe: []string{broadcast}, TTL: h.Config.TTL})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not sign a token"})
		return
	}
	reply := Reply{
		Broadcast: broadcast,
		RelayURL:  h.Config.RelayURL,
		Token:     token,
		ExpiresAt: exp.UTC(),
		ExpiresIn: int64(exp.Sub(h.Signer.Now()) / time.Second),
	}
	if h.Config.HLSURL != "" {
		reply.HLSURL = strings.ReplaceAll(h.Config.HLSURL, "{broadcast}", broadcast)
	}
	writeJSON(w, http.StatusOK, reply)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

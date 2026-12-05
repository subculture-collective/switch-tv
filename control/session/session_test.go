package session

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// testKey writes a private JWK as `moq auth generate` does (base64url JSON) and
// returns its path and public key.
func testKey(t *testing.T) (string, ed25519.PublicKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	k := map[string]any{
		"alg": "EdDSA", "key_ops": []string{"verify", "sign"}, "kty": "OKP", "crv": "Ed25519",
		"x": b64(pub), "d": b64(priv.Seed()), "kid": "test",
	}
	data, _ := json.Marshal(k)
	path := filepath.Join(t.TempDir(), "signing.jwk")
	if err := os.WriteFile(path, []byte(b64(data)), 0o600); err != nil {
		t.Fatal(err)
	}
	return path, pub
}

func decodeToken(t *testing.T, token string, pub ed25519.PublicKey) map[string]any {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("token has %d parts", len(parts))
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	if !ed25519.Verify(pub, []byte(parts[0]+"."+parts[1]), sig) {
		t.Fatal("signature does not verify")
	}
	var header map[string]string
	raw, _ := base64.RawURLEncoding.DecodeString(parts[0])
	if err := json.Unmarshal(raw, &header); err != nil || header["alg"] != "EdDSA" || header["kid"] != "test" {
		t.Fatalf("header %s", raw)
	}
	var claims map[string]any
	raw, _ = base64.RawURLEncoding.DecodeString(parts[1])
	if err := json.Unmarshal(raw, &claims); err != nil {
		t.Fatal(err)
	}
	return claims
}

func TestLoadSigner(t *testing.T) {
	path, _ := testKey(t)
	if _, err := LoadSigner(path); err != nil {
		t.Fatal(err)
	}
	public := filepath.Join(t.TempDir(), "public.jwk")
	_ = os.WriteFile(public, []byte(`{"kty":"OKP","crv":"Ed25519","x":"AAAA"}`), 0o600)
	if _, err := LoadSigner(public); err == nil || !strings.Contains(err.Error(), "public.jwk") {
		t.Fatalf("a public key loaded: %v", err)
	}
}

func TestHandler(t *testing.T) {
	path, pub := testKey(t)
	signer, err := LoadSigner(path)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 500_000_000)
	signer.Now = func() time.Time { return now }
	h := &Handler{Signer: signer, Config: Config{
		RelayURL: "https://relay.example",
		TTL:      5 * time.Minute,
		HLSURL:   "https://hls.example/{broadcast}/index.m3u8",
	}}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/session?broadcast=alice.hang", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("status %d, cache %q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	var reply Reply
	if err := json.NewDecoder(rec.Body).Decode(&reply); err != nil {
		t.Fatal(err)
	}
	if reply.Broadcast != "alice.hang" || reply.RelayURL != "https://relay.example" ||
		reply.HLSURL != "https://hls.example/alice.hang/index.m3u8" || reply.ExpiresIn != 299 {
		t.Fatalf("reply %+v", reply)
	}
	claims := decodeToken(t, reply.Token, pub)
	if got := claims["subscribe"]; len(got.([]any)) != 1 || got.([]any)[0] != "alice.hang/**" {
		t.Fatalf("subscribe %v", got)
	}
	if _, ok := claims["publish"]; ok {
		t.Fatal("a viewer's token may publish")
	}
	if exp := int64(claims["exp"].(float64)); exp != reply.ExpiresAt.Unix() || exp != now.Unix()+300 {
		t.Fatalf("exp %d, expires_at %v", exp, reply.ExpiresAt)
	}

	// Each viewer gets their own token.
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/session?broadcast=alice.hang", nil))
	var other Reply
	_ = json.NewDecoder(rec2.Body).Decode(&other)
	if other.Token == reply.Token {
		t.Fatal("two viewers got the same token")
	}

	for _, bad := range []string{"", "a/b.hang", "..", "Alice.hang", "-x", strings.Repeat("a", 65)} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/session?broadcast="+bad, nil))
		if rec.Code != http.StatusBadRequest {
			t.Errorf("broadcast %q: status %d", bad, rec.Code)
		}
	}

	rec = httptest.NewRecorder()
	(&Handler{}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/session?broadcast=a.hang", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured: status %d", rec.Code)
	}
}

// The relay's auth server must accept what this package signs. Runs when
// scripts/install-moq.sh has built the moq CLI.
func TestMoqVerifies(t *testing.T) {
	_, file, _, _ := runtime.Caller(0)
	moq := filepath.Join(filepath.Dir(file), "../../.tools/bin/moq")
	if _, err := os.Stat(moq); err != nil {
		t.Skip("no .tools/bin/moq; run scripts/install-moq.sh")
	}
	path, _ := testKey(t)
	signer, err := LoadSigner(path)
	if err != nil {
		t.Fatal(err)
	}
	token, _, err := signer.Sign(Claims{Subscribe: []string{"alice.hang"}, Publish: []string{"bob.hang"}, TTL: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(moq, "auth", "verify", "--key", path)
	cmd.Stdin = strings.NewReader(token)
	cmd.Env = withoutMoqVars(os.Environ())
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("moq auth verify: %v\n%s", err, out)
	}
	for _, want := range []string{`"alice.hang/**"`, `"bob.hang/**"`} {
		if !strings.Contains(string(out), want) {
			t.Errorf("verified claims lack %s: %s", want, out)
		}
	}
}

// moq refuses to start with an unknown MOQ_* variable in its environment.
func withoutMoqVars(env []string) []string {
	var out []string
	for _, e := range env {
		if !strings.HasPrefix(e, "MOQ_") {
			out = append(out, e)
		}
	}
	return out
}

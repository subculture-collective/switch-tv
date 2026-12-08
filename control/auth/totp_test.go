package auth

import (
	"bytes"
	"net/url"
	"strings"
	"testing"
	"time"
)

// The SHA-1 test vectors of RFC 6238, appendix B.
func TestTOTPVectors(t *testing.T) {
	secret := []byte("12345678901234567890")
	for unix, want := range map[int64]string{
		59:          "94287082",
		1111111109:  "07081804",
		1111111111:  "14050471",
		1234567890:  "89005924",
		2000000000:  "69279037",
		20000000000: "65353130",
	} {
		if got := totpCode(secret, unix/totpPeriod, 8); got != want {
			t.Errorf("code at %d = %s, want %s", unix, got, want)
		}
	}
}

func TestTOTPStep(t *testing.T) {
	secret := []byte("12345678901234567890")
	now := time.Unix(1234567890, 0)
	current := now.Unix() / totpPeriod
	for _, tc := range []struct {
		name     string
		step     int64
		lastStep int64
		ok       bool
	}{
		{"current", current, 0, true},
		{"one step back", current - 1, 0, true},
		{"one step ahead", current + 1, 0, true},
		{"two steps back", current - 2, 0, false},
		{"two steps ahead", current + 2, 0, false},
		{"already used", current, current, false},
		{"older than the last used", current - 1, current, false},
		{"newer than the last used", current + 1, current, true},
	} {
		step, ok := totpStep(secret, totpCode(secret, tc.step, totpDigits), now, tc.lastStep)
		if ok != tc.ok || (ok && step != tc.step) {
			t.Errorf("%s: got step %d, %v; want %d, %v", tc.name, step, ok, tc.step, tc.ok)
		}
	}
	if _, ok := totpStep(secret, "12345", now, 0); ok {
		t.Error("a short code matched")
	}
}

func TestSealSecret(t *testing.T) {
	key := bytes.Repeat([]byte{7}, TwoFactorKeyBytes)
	secret := []byte("12345678901234567890")
	sealed, err := sealSecret(key, "alice", secret)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(sealed, secret) {
		t.Fatal("the sealed secret holds the plain secret")
	}
	if got, err := openSecret(key, "alice", sealed); err != nil || !bytes.Equal(got, secret) {
		t.Fatalf("open = %q, %v", got, err)
	}
	if _, err := openSecret(key, "bob", sealed); err == nil {
		t.Error("a secret opened for another user")
	}
	other := bytes.Repeat([]byte{8}, TwoFactorKeyBytes)
	if _, err := openSecret(other, "alice", sealed); err == nil {
		t.Error("a secret opened with another key")
	}
	if _, err := sealSecret(nil, "alice", secret); err != errNoTwoFactorKey {
		t.Errorf("seal without a key: %v", err)
	}
}

func TestBackupCodes(t *testing.T) {
	codes := newBackupCodes()
	if len(codes) != backupCodeCount {
		t.Fatalf("%d codes", len(codes))
	}
	seen := map[string]bool{}
	for _, c := range codes {
		if len(c) != 19 || strings.Count(c, "-") != 3 || seen[c] {
			t.Fatalf("code %q", c)
		}
		seen[c] = true
		n := normalizeCode(c)
		if len(n) != 16 || isTOTPCode(n) {
			t.Fatalf("normalized %q", n)
		}
		if normalizeCode(strings.ToUpper(strings.ReplaceAll(c, "-", " "))) != n {
			t.Fatalf("%q does not normalize the same in capitals with spaces", c)
		}
	}
	if !isTOTPCode(normalizeCode("123 456")) || isTOTPCode("12345a") {
		t.Error("isTOTPCode")
	}
}

func TestTOTPURI(t *testing.T) {
	u, err := url.Parse(totpURI([]byte("12345678901234567890"), "alice_1"))
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	if u.Scheme != "otpauth" || u.Host != "totp" || u.Path != "/Zaal:alice_1" ||
		q.Get("secret") != "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" || q.Get("issuer") != "Zaal" || q.Get("digits") != "6" || q.Get("period") != "30" {
		t.Fatalf("uri = %s", u)
	}
}

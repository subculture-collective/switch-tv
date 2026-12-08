package auth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6238 TOTP uses HMAC-SHA1, which authenticator apps expect.
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

// TOTP as RFC 6238 and every authenticator app use it: HMAC-SHA1, six digits,
// 30-second steps. A code is accepted one step either side of now.
const (
	totpDigits      = 6
	totpPeriod      = 30 // seconds
	totpSkew        = 1  // steps
	totpSecretBytes = 20
	totpIssuer      = "Zaal"

	// TwoFactorKeyBytes is the length of Config.TwoFactorKey (AES-256).
	TwoFactorKeyBytes = 32

	backupCodeCount = 10
	backupCodeBytes = 10 // 80 bits, 16 base32 characters
)

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// totpCode returns the code for one time step.
func totpCode(secret []byte, step int64, digits int) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(step))
	mac := hmac.New(sha1.New, secret)
	mac.Write(msg[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	value := binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff
	mod := uint32(1)
	for range digits {
		mod *= 10
	}
	return fmt.Sprintf("%0*d", digits, value%mod)
}

// totpStep returns the newest time step within totpSkew of now whose code is
// code and that is after lastStep, the newest step already used. A step at or
// before lastStep is refused, so a code works once.
func totpStep(secret []byte, code string, now time.Time, lastStep int64) (int64, bool) {
	current := now.Unix() / totpPeriod
	var found int64
	ok := false
	// Every candidate is compared, in constant time, whatever matched before.
	for step := current - totpSkew; step <= current+totpSkew; step++ {
		match := subtle.ConstantTimeCompare([]byte(totpCode(secret, step, totpDigits)), []byte(code)) == 1
		if match && step > lastStep {
			found, ok = step, true
		}
	}
	return found, ok
}

// totpURI is the otpauth:// URI an authenticator app reads from the QR code.
func totpURI(secret []byte, account string) string {
	q := url.Values{}
	q.Set("secret", b32.EncodeToString(secret))
	q.Set("issuer", totpIssuer)
	q.Set("algorithm", "SHA1")
	q.Set("digits", fmt.Sprint(totpDigits))
	q.Set("period", fmt.Sprint(totpPeriod))
	return "otpauth://totp/" + url.PathEscape(totpIssuer+":"+account) + "?" + q.Encode()
}

// The TOTP secret is sealed with AES-256-GCM. The additional data binds it to
// its user, so a sealed secret copied to another row does not open.
func secretAAD(userID string) []byte { return []byte("zaal two-factor v1 " + userID) }

func sealSecret(key []byte, userID string, secret []byte) ([]byte, error) {
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	_, _ = rand.Read(nonce)
	return gcm.Seal(nonce, nonce, secret, secretAAD(userID)), nil
}

func openSecret(key []byte, userID string, sealed []byte) ([]byte, error) {
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	if len(sealed) < gcm.NonceSize() {
		return nil, errors.New("sealed secret too short")
	}
	nonce, body := sealed[:gcm.NonceSize()], sealed[gcm.NonceSize():]
	return gcm.Open(nil, nonce, body, secretAAD(userID))
}

func newGCM(key []byte) (cipher.AEAD, error) {
	if len(key) != TwoFactorKeyBytes {
		return nil, errNoTwoFactorKey
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

var errNoTwoFactorKey = errors.New("no two-factor key configured")

// newBackupCodes returns backup codes as the user sees them, such as
// abcd-efgh-ijkl-mnop.
func newBackupCodes() []string {
	codes := make([]string, backupCodeCount)
	for i := range codes {
		raw := make([]byte, backupCodeBytes)
		_, _ = rand.Read(raw)
		c := strings.ToLower(b32.EncodeToString(raw))
		codes[i] = c[0:4] + "-" + c[4:8] + "-" + c[8:12] + "-" + c[12:16]
	}
	return codes
}

// normalizeCode drops spaces and dashes and lowercases, so a code can be typed
// in any grouping.
func normalizeCode(code string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r == ' ' || r == '-' || r == '\t':
			return -1
		case 'A' <= r && r <= 'Z':
			return r + 'a' - 'A'
		}
		return r
	}, code)
}

// isTOTPCode reports whether a normalized code has the shape of an
// authenticator code rather than a backup code.
func isTOTPCode(code string) bool {
	if len(code) != totpDigits {
		return false
	}
	for _, r := range code {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// backupCodeHash is what is stored for a normalized backup code. The codes
// have 80 random bits, so a plain hash cannot be reversed by guessing.
func backupCodeHash(userID, code string) []byte {
	sum := sha256.Sum256([]byte(userID + ":" + code))
	return sum[:]
}

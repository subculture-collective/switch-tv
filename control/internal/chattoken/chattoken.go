// Package chattoken makes the connection tokens that identify a signed-in user
// to chat. controld signs them and the Centrifugo gateways verify them with the
// same secret: https://centrifugal.dev/docs/server/authentication
package chattoken

import (
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	// TTL is how long a token lasts. Clients fetch a new one before it expires,
	// so a sign-out or a change of role reaches chat within this time.
	TTL = 5 * time.Minute
	// MinSecretBytes is the shortest secret HS256 should be used with.
	MinSecretBytes = 32
)

// Identity is what the chat service learns about a signed-in user. It travels
// in the token's meta claim, which gateways pass to the chat service and never
// show to clients.
type Identity struct {
	Name string `json:"name"`
	Role string `json:"role"`
}

// Sign returns a token for the user that is valid until expires.
func Sign(secret []byte, userID string, identity Identity, expires time.Time) (string, error) {
	return jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":  userID,
		"exp":  expires.Unix(),
		"meta": identity,
	}).SignedString(secret)
}

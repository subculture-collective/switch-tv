package auth

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const maxPasskeyNameRunes = 50

// passkeyUser is a User as go-webauthn sees it. The user handle is the
// account's UUID, which holds nothing personal.
type passkeyUser struct {
	*User
	credentials []webauthn.Credential
}

func (u passkeyUser) WebAuthnID() []byte {
	id := uuid.MustParse(u.ID)
	return id[:]
}
func (u passkeyUser) WebAuthnName() string                       { return u.Email }
func (u passkeyUser) WebAuthnDisplayName() string                { return u.Name }
func (u passkeyUser) WebAuthnCredentials() []webauthn.Credential { return u.credentials }

func (s *Service) loadPasskeyUser(ctx context.Context, u *User) (passkeyUser, error) {
	rows, err := s.db.Query(ctx, "SELECT credential FROM passkeys WHERE user_id = $1", u.ID)
	if err != nil {
		return passkeyUser{}, err
	}
	creds, err := pgx.CollectRows(rows, pgx.RowTo[webauthn.Credential])
	return passkeyUser{User: u, credentials: creds}, err
}

// Passkey is a registered passkey as its owner sees it.
type Passkey struct {
	// ID is the credential ID, base64url without padding.
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
}

type challengeReply struct {
	ChallengeID string `json:"challenge_id"`
	Options     any    `json:"options"`
}

type challengeAnswer struct {
	ChallengeID string          `json:"challenge_id"`
	Name        string          `json:"name"`
	Credential  json.RawMessage `json:"credential"`
}

// saveChallenge keeps a ceremony's session data until its finish call.
func (s *Service) saveChallenge(ctx context.Context, userID *string, purpose string, session *webauthn.SessionData) (string, error) {
	id := rand.Text()
	data, err := json.Marshal(session)
	if err != nil {
		return "", err
	}
	_, err = s.db.Exec(ctx, "INSERT INTO webauthn_challenges (id, user_id, purpose, session, expires_at) VALUES ($1, $2, $3, $4, $5)",
		id, userID, purpose, data, time.Now().Add(challengeTTL))
	return id, err
}

// takeChallenge deletes a challenge and returns its session data, or
// errNotFound if it is unknown, expired, used or someone else's.
func (s *Service) takeChallenge(ctx context.Context, id string, userID *string, purpose string) (webauthn.SessionData, error) {
	var session webauthn.SessionData
	err := s.db.QueryRow(ctx,
		`DELETE FROM webauthn_challenges WHERE id = $1 AND purpose = $2 AND user_id IS NOT DISTINCT FROM $3 AND expires_at > now()
		 RETURNING session`, id, purpose, userID).Scan(&session)
	if errors.Is(err, pgx.ErrNoRows) {
		return session, errNotFound
	}
	return session, err
}

func (s *Service) passkeyRegisterBegin(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user, err := s.loadPasskeyUser(ctx, UserFrom(ctx))
	if err != nil {
		s.internal(w, "load passkeys", err)
		return
	}
	creation, session, err := s.webauthn.BeginRegistration(user,
		// A discoverable credential lets the user sign in without typing an address.
		webauthn.WithResidentKeyRequirement(protocol.ResidentKeyRequirementRequired),
		webauthn.WithExclusions(webauthn.Credentials(user.credentials).CredentialDescriptors()))
	if err != nil {
		s.internal(w, "begin passkey registration", err)
		return
	}
	id, err := s.saveChallenge(ctx, &user.ID, "register", session)
	if err != nil {
		s.internal(w, "save challenge", err)
		return
	}
	writeJSON(w, http.StatusOK, challengeReply{ChallengeID: id, Options: creation})
}

func (s *Service) passkeyRegisterFinish(w http.ResponseWriter, r *http.Request) {
	var req challengeAnswer
	if !decode(w, r, &req) {
		return
	}
	name := cmp.Or(strings.TrimSpace(req.Name), "Passkey")
	if utf8.RuneCountInString(name) > maxPasskeyNameRunes || strings.ContainsFunc(name, unicode.IsControl) {
		writeError(w, http.StatusBadRequest, "passkey name needs at most 50 characters on one line")
		return
	}
	ctx := r.Context()
	user, err := s.loadPasskeyUser(ctx, UserFrom(ctx))
	if err != nil {
		s.internal(w, "load passkeys", err)
		return
	}
	session, err := s.takeChallenge(ctx, req.ChallengeID, &user.ID, "register")
	if errors.Is(err, errNotFound) {
		writeError(w, http.StatusBadRequest, "the passkey request expired; try again")
		return
	}
	if err != nil {
		s.internal(w, "read challenge", err)
		return
	}
	parsed, err := protocol.ParseCredentialCreationResponseBytes(req.Credential)
	var cred *webauthn.Credential
	if err == nil {
		cred, err = s.webauthn.CreateCredential(user, session, parsed)
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "the passkey could not be verified")
		return
	}
	data, err := json.Marshal(cred)
	if err != nil {
		s.internal(w, "encode passkey", err)
		return
	}
	var key Passkey
	err = s.db.QueryRow(ctx,
		"INSERT INTO passkeys (id, user_id, name, credential) VALUES ($1, $2, $3, $4) RETURNING name, created_at, last_used_at",
		cred.ID, user.ID, name, data).Scan(&key.Name, &key.CreatedAt, &key.LastUsedAt)
	if constraint(err) == "passkeys_pkey" {
		writeError(w, http.StatusConflict, "that passkey is already registered")
		return
	}
	if err != nil {
		s.internal(w, "save passkey", err)
		return
	}
	key.ID = base64.RawURLEncoding.EncodeToString(cred.ID)
	writeJSON(w, http.StatusCreated, key)
}

func (s *Service) listPasskeys(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.Query(r.Context(),
		"SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY created_at",
		UserFrom(r.Context()).ID)
	if err != nil {
		s.internal(w, "list passkeys", err)
		return
	}
	keys, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Passkey, error) {
		var key Passkey
		var id []byte
		err := row.Scan(&id, &key.Name, &key.CreatedAt, &key.LastUsedAt)
		key.ID = base64.RawURLEncoding.EncodeToString(id)
		return key, err
	})
	if err != nil {
		s.internal(w, "list passkeys", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"passkeys": keys})
}

func (s *Service) deletePasskey(w http.ResponseWriter, r *http.Request) {
	id, err := base64.RawURLEncoding.DecodeString(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, "no such passkey")
		return
	}
	tag, err := s.db.Exec(r.Context(), "DELETE FROM passkeys WHERE id = $1 AND user_id = $2", id, UserFrom(r.Context()).ID)
	if err != nil {
		s.internal(w, "delete passkey", err)
		return
	}
	if tag.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "no such passkey")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) passkeySignInBegin(w http.ResponseWriter, r *http.Request) {
	if !s.allowIP(w, r) {
		return
	}
	assertion, session, err := s.webauthn.BeginDiscoverableLogin()
	if err != nil {
		s.internal(w, "begin passkey sign-in", err)
		return
	}
	id, err := s.saveChallenge(r.Context(), nil, "sign-in", session)
	if err != nil {
		s.internal(w, "save challenge", err)
		return
	}
	writeJSON(w, http.StatusOK, challengeReply{ChallengeID: id, Options: assertion})
}

func (s *Service) passkeySignInFinish(w http.ResponseWriter, r *http.Request) {
	var req challengeAnswer
	if !decode(w, r, &req) || !s.allowIP(w, r) {
		return
	}
	ctx := r.Context()
	session, err := s.takeChallenge(ctx, req.ChallengeID, nil, "sign-in")
	if errors.Is(err, errNotFound) {
		writeError(w, http.StatusBadRequest, "the passkey request expired; try again")
		return
	}
	if err != nil {
		s.internal(w, "read challenge", err)
		return
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(req.Credential)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "the passkey was not accepted")
		return
	}
	found, cred, err := s.webauthn.ValidatePasskeyLogin(func(_, userHandle []byte) (webauthn.User, error) {
		id, err := uuid.FromBytes(userHandle)
		if err != nil {
			return nil, err
		}
		u, err := s.userByID(ctx, id.String())
		if err != nil {
			return nil, err
		}
		return s.loadPasskeyUser(ctx, u)
	}, session, parsed)
	if err != nil || cred.Authenticator.CloneWarning {
		writeError(w, http.StatusUnauthorized, "the passkey was not accepted")
		return
	}
	user := found.(passkeyUser)
	// Keep the new signature counter and flags.
	data, err := json.Marshal(cred)
	if err == nil {
		_, err = s.db.Exec(ctx, "UPDATE passkeys SET credential = $3, last_used_at = now() WHERE id = $1 AND user_id = $2",
			cred.ID, user.ID, data)
	}
	if err != nil {
		s.internal(w, "update passkey", err)
		return
	}
	s.signInAs(w, r, user.ID)
}

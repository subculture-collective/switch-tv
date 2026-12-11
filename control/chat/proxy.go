package chat

import (
	"cmp"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/subculture-collective/zaal/control/health"
	"github.com/subculture-collective/zaal/control/internal/chattoken"
)

// Centrifugo's proxy protocol: https://centrifugal.dev/docs/server/proxy
type proxyReply struct {
	Result any         `json:"result,omitempty"`
	Error  *proxyError `json:"error,omitempty"`
}

type proxyError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcRequest struct {
	// User and Meta come from the connection token the gateway verified. Both
	// are empty for a guest.
	User string `json:"user"`
	// Client is the connection, which tells guests apart.
	Client string             `json:"client"`
	Meta   chattoken.Identity `json:"meta"`
	Method string             `json:"method"`
	Data   struct {
		moderation
		Text string `json:"text"`
		// Name asks chat:card for a user by name, as a mention gives it.
		Name string `json:"name"`
		// ReplyTo is the message chat:send answers.
		ReplyTo string `json:"reply_to"`
		// FromMS, ToMS and After ask chat:replay for a stretch of time.
		FromMS int64  `json:"from_ms"`
		ToMS   int64  `json:"to_ms"`
		After  uint64 `json:"after"`
	} `json:"data"`
}

// caller is who made a call. A guest has no ID.
type caller struct {
	id, name, role string
}

func (c caller) moderator() bool {
	return c.id != "" && (c.role == "moderator" || c.role == "admin")
}

func (c caller) admin() bool {
	return c.id != "" && c.role == "admin"
}

// Error codes in refused calls. Application codes must be in 400-1999.
const (
	codeBadRequest = 400
	codeSignIn     = 401
	codeForbidden  = 403
	codeNotFound   = 404
	codeBlocked    = 422
	codeRestricted = 423 // banned or timed out
	codeTooFast    = 429 // rate limit or slow mode
)

// refusal is why the service will not carry out a call. The gateway passes it
// to the caller only.
type refusal struct {
	code   int
	reason string
}

func (r *refusal) Error() string { return r.reason }

const maxRequestBytes = 16 << 10

// Handler serves the endpoints the Centrifugo gateways call. It trusts the user
// named in a request, so only the gateways may be able to reach it.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", health.Handler)
	mux.HandleFunc("POST /centrifugo/rpc", s.rpc)
	return mux
}

// rpc handles the calls clients make over their WebSocket.
func (s *Service) rpc(w http.ResponseWriter, r *http.Request) {
	receivedAt := time.Now()
	var req rpcRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBytes)).Decode(&req); err != nil {
		reply(w, proxyReply{Error: &proxyError{codeBadRequest, "invalid request"}})
		return
	}
	from := caller{id: req.User, name: req.Meta.Name, role: req.Meta.Role}
	if from.name == "" {
		from = caller{}
	}

	var data any
	var err error
	switch req.Method {
	case "chat:send":
		data, err = s.send(r.Context(), req.Data.Channel, from, req.Data.Text, req.Data.ReplyTo, receivedAt)
	case "chat:history":
		data, err = s.recent(r.Context(), req.Data.Channel, from)
	case "chat:replay":
		data, err = s.replay(r.Context(), req.Data.Channel, req.Data.FromMS, req.Data.ToMS, req.Data.After)
	case "chat:delete", "chat:timeout", "chat:ban", "chat:unban", "chat:slow",
		"chat:approve", "chat:reject", "chat:links":
		data, err = s.moderate(r.Context(), strings.TrimPrefix(req.Method, channelPrefix), from, req.Data.moderation, receivedAt)
	case "chat:card":
		// A guest has no account, so their connection stands in.
		key := cmp.Or(req.User, "client "+req.Client)
		data, err = s.card(r.Context(), req.Data.Channel, key, req.Data.UserID, req.Data.Name, receivedAt)
	case "chat:user":
		data, err = s.userHistory(r.Context(), from, req.Data.UserID)
	case "chat:pending":
		data, err = s.review(r.Context(), req.Data.Channel, from)
	case "chat:audit":
		data, err = s.auditLog(r.Context(), from, req.Data.Before)
	default:
		err = &refusal{codeBadRequest, "unknown method"}
	}

	var refused *refusal
	switch {
	case errors.As(err, &refused):
		countCall(req.Method, strconv.Itoa(refused.code))
		reply(w, proxyReply{Error: &proxyError{refused.code, refused.reason}})
	case err != nil:
		countCall(req.Method, "error")
		// The gateway turns this into a temporary "internal server error".
		log.Printf("%s: %v", req.Method, err)
		http.Error(w, "chat unavailable", http.StatusInternalServerError)
	default:
		countCall(req.Method, "ok")
		reply(w, proxyReply{Result: map[string]any{"data": data}})
	}
}

func reply(w http.ResponseWriter, body proxyReply) {
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Printf("write reply: %v", err)
	}
}

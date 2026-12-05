package chat

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/subculture-collective/switch-tv/control/health"
)

// Centrifugo's proxy protocol: https://centrifugal.dev/docs/server/proxy
type proxyReply struct {
	Result     any         `json:"result,omitempty"`
	Error      *proxyError `json:"error,omitempty"`
	Disconnect *proxyError `json:"disconnect,omitempty"`
}

type proxyError struct {
	Code    int    `json:"code"`
	Message string `json:"message,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

type connectRequest struct {
	Data struct {
		Name string `json:"name"`
	} `json:"data"`
}

type rpcRequest struct {
	User   string `json:"user"`
	Method string `json:"method"`
	Data   struct {
		Channel string `json:"channel"`
		Text    string `json:"text"`
	} `json:"data"`
}

const (
	maxRequestBytes = 16 << 10
	// Application error codes must be in 400-1999, terminal disconnects in 4500-4999.
	codeBadRequest       = 400
	disconnectBadRequest = 4501
)

// Handler serves the endpoints the Centrifugo gateways call. It trusts the user
// named in a request, so only the gateways may be able to reach it.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", health.Handler)
	mux.HandleFunc("POST /centrifugo/connect", s.connect)
	mux.HandleFunc("POST /centrifugo/rpc", s.rpc)
	return mux
}

// connect gives a new connection its identity. This is a placeholder until
// accounts exist: the client picks any name and nothing verifies it.
func (s *Service) connect(w http.ResponseWriter, r *http.Request) {
	var req connectRequest
	err := decode(w, r, &req)
	var name string
	if err == nil {
		name, err = clean("name", req.Data.Name, maxNameRunes)
	}
	if err != nil {
		reply(w, proxyReply{Disconnect: &proxyError{Code: disconnectBadRequest, Reason: "invalid name"}})
		return
	}
	reply(w, proxyReply{Result: map[string]string{"user": name}})
}

// rpc handles the chat:send and chat:history calls clients make over their WebSocket.
func (s *Service) rpc(w http.ResponseWriter, r *http.Request) {
	receivedAt := time.Now()
	var req rpcRequest
	if err := decode(w, r, &req); err != nil {
		reply(w, proxyReply{Error: &proxyError{Code: codeBadRequest, Message: "invalid request"}})
		return
	}

	var data any
	var err error
	switch req.Method {
	case "chat:send":
		data, err = s.send(r.Context(), req.Data.Channel, req.User, req.Data.Text, receivedAt)
	case "chat:history":
		var messages []Message
		messages, err = s.recent(r.Context(), req.Data.Channel)
		data = map[string]any{"messages": messages}
	default:
		reply(w, proxyReply{Error: &proxyError{Code: codeBadRequest, Message: "unknown method"}})
		return
	}

	switch {
	case errors.Is(err, errInvalid):
		reply(w, proxyReply{Error: &proxyError{Code: codeBadRequest, Message: err.Error()}})
	case err != nil:
		// The gateway turns this into a temporary "internal server error".
		log.Printf("%s: %v", req.Method, err)
		http.Error(w, "chat unavailable", http.StatusInternalServerError)
	default:
		reply(w, proxyReply{Result: map[string]any{"data": data}})
	}
}

func decode(w http.ResponseWriter, r *http.Request, into any) error {
	return json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBytes)).Decode(into)
}

func reply(w http.ResponseWriter, body proxyReply) {
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Printf("write reply: %v", err)
	}
}

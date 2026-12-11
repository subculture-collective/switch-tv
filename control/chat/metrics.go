package chat

import (
	"slices"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

var calls = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "switchtv_chat_calls_total",
	Help: "Calls clients made through the gateway, by method and result: ok, error, or the refusal code (400-429).",
}, []string{"method", "result"})

var methods = []string{"chat:send", "chat:history", "chat:card", "chat:delete", "chat:timeout", "chat:ban", "chat:unban", "chat:slow",
	"chat:pending", "chat:approve", "chat:reject", "chat:links"}

var classified = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "switchtv_chat_classified_total",
	Help: "Messages the classifier scored, by result: passed, held, or failed (an error or no score in time; the message was sent).",
}, []string{"result"})

func countClassified(result string) { classified.WithLabelValues(result).Inc() }

// countCall counts a call. Methods outside the known set count as "other", so
// a client cannot add labels.
func countCall(method, result string) {
	if !slices.Contains(methods, method) {
		method = "other"
	}
	calls.WithLabelValues(method, result).Inc()
}

// Each method's successes start at zero, so the first shows in increase().
func init() {
	for _, method := range methods {
		calls.WithLabelValues(method, "ok")
	}
}

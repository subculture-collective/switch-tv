package qoe

import (
	"strconv"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

// Players' events as Prometheus metrics, for the dashboard in deploy/monitoring.
// Only labels from a fixed set: broadcasts and rungs are names a client chooses,
// so they are only in the store.
var (
	latency = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "switchtv_qoe_latency_seconds",
		Help: "Viewers' latency behind the live edge, one reading per player every 5 s while playing.",
		// Targets: under 1 s on MoQ, under 4 s on LL-HLS.
		Buckets: []float64{0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10},
	}, []string{"tier"})
	startup = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "switchtv_qoe_startup_seconds",
		Help:    "Time from a player's start to its first picture.",
		Buckets: []float64{0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 30},
	}, []string{"tier"})
	rebuffer = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "switchtv_qoe_rebuffer_seconds",
		Help:    "Rebuffers, from when the player noticed the stall until it played again.",
		Buckets: []float64{0.25, 0.5, 1, 2, 4, 8, 16, 60},
	}, []string{"tier"})
	tierChanges = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "switchtv_qoe_tier_changes_total",
		Help: "Players that started on or moved to a tier, by why: start, or the reason for a fallback or return.",
	}, []string{"tier", "reason"})
	playerErrors = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "switchtv_qoe_errors_total",
		Help: "Errors players reported.",
	}, []string{"tier", "code", "fatal"})
	batches = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "switchtv_qoe_batches_total",
		Help: "QoE batches by result: stored, refused (bad), limited (rate) or failed (store).",
	}, []string{"result"})
)

func observe(b Batch) {
	for _, e := range b.Events {
		switch e.Type {
		case "latency":
			latency.WithLabelValues(e.Tier).Observe(seconds(*e.Ms))
		case "startup":
			startup.WithLabelValues(e.Tier).Observe(seconds(*e.Ms))
		case "rebuffer":
			rebuffer.WithLabelValues(e.Tier).Observe(seconds(*e.Ms))
		case "tier":
			tierChanges.WithLabelValues(e.Tier, e.Reason).Inc()
		case "error":
			playerErrors.WithLabelValues(e.Tier, e.Code, strconv.FormatBool(*e.Fatal)).Inc()
		}
	}
}

func seconds(ms int64) float64 { return float64(ms) / 1000 }

// Every series starts at zero, so the first event of each kind shows in
// increase() and rate() rather than being taken as where the series began.
func init() {
	for tier := range tiers {
		latency.WithLabelValues(tier)
		startup.WithLabelValues(tier)
		rebuffer.WithLabelValues(tier)
		for reason := range reasons {
			tierChanges.WithLabelValues(tier, reason)
		}
		for code := range codes {
			playerErrors.WithLabelValues(tier, code, "true")
			playerErrors.WithLabelValues(tier, code, "false")
		}
	}
	for _, result := range []string{"stored", "refused", "limited", "failed"} {
		batches.WithLabelValues(result)
	}
}

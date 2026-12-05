package ingest

import (
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

// The gateway's Prometheus metrics. ingestd serves them with -metrics.
var (
	keyChecks = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "switchtv_ingest_admissions_total",
		Help: "SRT callers, WHIP offers and RTMP publishes by protocol and outcome: allowed, unauthorized, forbidden or unavailable.",
	}, []string{"broadcast", "protocol", "outcome"})
	srtCallers = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "switchtv_ingest_srt_callers",
		Help: "SRT callers the gateway is forwarding, admitted or not yet.",
	}, []string{"broadcast"})
	srtBytes = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "switchtv_ingest_srt_received_bytes_total",
		Help: "SRT bytes forwarded from streamers to the moq import listener.",
	}, []string{"broadcast"})
	srtDropped = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "switchtv_ingest_srt_dropped_packets_total",
		Help: "SRT packets dropped because a caller's queue was full.",
	}, []string{"broadcast"})
)

func (d decision) label() string {
	switch d {
	case allowed:
		return "allowed"
	case unauthorized:
		return "unauthorized"
	case forbidden:
		return "forbidden"
	}
	return "unavailable"
}

// zeroMetrics starts a broadcast's series at zero, so its first admission shows
// in increase() and rate().
func zeroMetrics(broadcast string) {
	for _, protocol := range []string{"srt", "whip", "rtmp"} {
		for d := allowed; d <= unavailable; d++ {
			keyChecks.WithLabelValues(broadcast, protocol, d.label())
		}
	}
	srtCallers.WithLabelValues(broadcast)
	srtBytes.WithLabelValues(broadcast)
	srtDropped.WithLabelValues(broadcast)
}

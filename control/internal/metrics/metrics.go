// Package metrics serves Prometheus metrics on an address of their own, apart
// from the API a service serves, so a scraper can reach them and nothing else.
package metrics

import (
	"log"
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Serve serves the default registry at /metrics on addr, in the background.
// An empty addr serves nothing.
func Serve(addr string) {
	if addr == "" {
		return
	}
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", promhttp.Handler())
	server := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Printf("metrics on %s/metrics", addr)
	go func() { log.Fatal(server.ListenAndServe()) }()
}

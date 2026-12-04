// Package health serves the control plane's liveness check.
package health

import (
	"io"
	"net/http"
)

// Handler reports that the process is up.
func Handler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"status":"ok"}`+"\n")
}

// Command chatd runs the chat service behind the Centrifugo gateways.
// Configuration is read from the environment; see deploy/chat/README.md.
package main

import (
	"cmp"
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/nats-io/nats.go"

	"github.com/subculture-collective/switch-tv/control/chat"
	"github.com/subculture-collective/switch-tv/control/internal/metrics"
)

func main() {
	addr := cmp.Or(os.Getenv("CHAT_ADDR"), "127.0.0.1:4488")
	natsURL := cmp.Or(os.Getenv("NATS_URL"), "nats://127.0.0.1:4486")
	cfg, err := config()
	if err != nil {
		log.Fatal(err)
	}

	nc, err := nats.Connect(natsURL, nats.Name("chatd"), nats.MaxReconnects(-1))
	if err != nil {
		log.Fatalf("connect to NATS: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	service, err := chat.New(ctx, nc, cfg)
	cancel()
	if err != nil {
		log.Fatal(err)
	}

	metrics.Serve(os.Getenv("CHAT_METRICS_ADDR"))
	server := &http.Server{Addr: addr, Handler: service.Handler(), ReadHeaderTimeout: 5 * time.Second}
	log.Printf("chat service on %s with %d blocked terms", addr, len(cfg.Blocklist))
	log.Fatal(server.ListenAndServe())
}

func config() (chat.Config, error) {
	var cfg chat.Config
	if path := os.Getenv("CHAT_BLOCKLIST"); path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			return cfg, fmt.Errorf("CHAT_BLOCKLIST: %w", err)
		}
		for line := range strings.Lines(string(data)) {
			if term := strings.TrimSpace(line); term != "" && !strings.HasPrefix(term, "#") {
				cfg.Blocklist = append(cfg.Blocklist, term)
			}
		}
	}
	if value := os.Getenv("CHAT_USER_INTERVAL"); value != "" {
		d, err := time.ParseDuration(value)
		if err != nil || d <= 0 {
			return cfg, fmt.Errorf("CHAT_USER_INTERVAL %q: need a duration such as 1s", value)
		}
		cfg.UserInterval = d
	}
	if value := os.Getenv("CHAT_USER_BURST"); value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return cfg, fmt.Errorf("CHAT_USER_BURST %q: need a number of messages", value)
		}
		cfg.UserBurst = n
	}
	if value := os.Getenv("CHAT_BATCH_INTERVAL"); value != "" {
		d, err := time.ParseDuration(value)
		if err != nil || d <= 0 {
			return cfg, fmt.Errorf("CHAT_BATCH_INTERVAL %q: need a duration such as 150ms", value)
		}
		cfg.BatchInterval = d
	}
	if value := os.Getenv("CHAT_BATCH_RATE"); value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 {
			return cfg, fmt.Errorf("CHAT_BATCH_RATE %q: need a number of messages a second", value)
		}
		cfg.BatchRate = n
	}
	return cfg, nil
}

// Command chatd runs the chat service behind the Centrifugo gateways.
package main

import (
	"cmp"
	"context"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/nats-io/nats.go"

	"github.com/subculture-collective/switch-tv/control/chat"
)

func main() {
	addr := cmp.Or(os.Getenv("CHAT_ADDR"), "127.0.0.1:4488")
	natsURL := cmp.Or(os.Getenv("NATS_URL"), "nats://127.0.0.1:4486")

	nc, err := nats.Connect(natsURL, nats.Name("chatd"), nats.MaxReconnects(-1))
	if err != nil {
		log.Fatalf("connect to NATS: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	service, err := chat.New(ctx, nc)
	cancel()
	if err != nil {
		log.Fatal(err)
	}

	server := &http.Server{Addr: addr, Handler: service.Handler(), ReadHeaderTimeout: 5 * time.Second}
	log.Printf("chat service on %s", addr)
	log.Fatal(server.ListenAndServe())
}

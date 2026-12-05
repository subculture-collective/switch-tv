// Command ingestd is the ingest gateway's key check: it listens on each
// stream's public SRT, WHIP and RTMP ports and forwards only streamers whose key
// may publish that stream to its `moq import` listeners. services/ingest/ingest.sh
// starts it; see services/ingest/README.md.
//
//	ingestd -auth URL|off [-bind ADDR] [-backend ADDR] [-cors-origin ORIGIN]... [-metrics ADDR] NAME.hang:SRT-PORT:WHIP-PORT[:RTMP-PORT]...
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/subculture-collective/switch-tv/control/ingest"
	"github.com/subculture-collective/switch-tv/control/internal/metrics"
)

var streamPattern = regexp.MustCompile(`^([^:]+\.hang):([0-9]+):([0-9]+)(?::([0-9]+))?$`)

func main() {
	authURL := flag.String("auth", "", "controld's internal API, such as http://127.0.0.1:4485, or off to accept every stream")
	bind := flag.String("bind", "127.0.0.1", "public IPv4 address streamers connect to")
	backend := flag.String("backend", "127.0.0.2", "address the moq import listeners bind, on the same ports")
	metricsAddr := flag.String("metrics", "", "address that serves Prometheus metrics at /metrics, such as 127.0.0.1:9103; none by default")
	var origins []string
	flag.Func("cors-origin", "browser origin allowed to publish over WHIP (repeatable)", func(s string) error {
		origins = append(origins, s)
		return nil
	})
	flag.Parse()
	if *authURL == "" || flag.NArg() == 0 {
		fmt.Fprintln(os.Stderr, "usage: ingestd -auth URL|off [flags] NAME.hang:SRT-PORT:WHIP-PORT[:RTMP-PORT]...")
		flag.PrintDefaults()
		os.Exit(2)
	}
	var auth ingest.Authorizer
	if *authURL != "off" {
		auth = &ingest.Control{URL: strings.TrimRight(*authURL, "/")}
	} else {
		log.Print("ingest: INGEST_AUTH=off, so anyone who can reach a port can publish")
	}

	metrics.Serve(*metricsAddr)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	errs := make(chan error, 3*flag.NArg())
	for _, spec := range flag.Args() {
		m := streamPattern.FindStringSubmatch(spec)
		if m == nil {
			log.Fatalf("ingest: want NAME.hang:SRT-PORT:WHIP-PORT[:RTMP-PORT], got %q", spec)
		}
		name, srtPort, whipPort := m[1], port(m[2]), port(m[3])

		conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(*bind), Port: srtPort})
		if err != nil {
			log.Fatalf("ingest: %s SRT: %v", name, err)
		}
		_ = conn.SetReadBuffer(4 << 20)
		srt := &ingest.SRTProxy{
			Broadcast: name,
			Conn:      conn,
			Backend:   &net.UDPAddr{IP: net.ParseIP(*backend), Port: srtPort},
			Auth:      auth,
		}
		go func() { errs <- srt.Serve(ctx) }()

		whipBackend := &url.URL{Scheme: "http", Host: net.JoinHostPort(*backend, strconv.Itoa(whipPort))}
		listener, err := net.Listen("tcp4", net.JoinHostPort(*bind, strconv.Itoa(whipPort)))
		if err != nil {
			log.Fatalf("ingest: %s WHIP: %v", name, err)
		}
		server := &http.Server{
			Handler:           ingest.NewWHIPProxy(name, whipBackend, auth, origins),
			ReadHeaderTimeout: 5 * time.Second,
		}
		context.AfterFunc(ctx, func() { _ = server.Close() })
		go func() { errs <- server.Serve(listener) }()

		if m[4] == "" {
			continue
		}
		rtmpPort := port(m[4])
		rtmpListener, err := net.Listen("tcp4", net.JoinHostPort(*bind, strconv.Itoa(rtmpPort)))
		if err != nil {
			log.Fatalf("ingest: %s RTMP: %v", name, err)
		}
		rtmp := &ingest.RTMPProxy{
			Broadcast: name,
			Listener:  rtmpListener,
			Backend:   net.JoinHostPort(*backend, strconv.Itoa(rtmpPort)),
			Auth:      auth,
		}
		go func() { errs <- rtmp.Serve(ctx) }()
	}
	log.Printf("ingest: gateway on %s for %d stream(s)", *bind, flag.NArg())

	select {
	case <-ctx.Done():
	case err := <-errs:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("ingest: %v", err)
		}
	}
}

func port(s string) int {
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > 65535 {
		log.Fatalf("ingest: bad port %q", s)
	}
	return n
}

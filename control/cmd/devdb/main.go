// Command devdb runs a throwaway Postgres for local development and the browser
// tests, on 127.0.0.1, until it gets SIGINT or SIGTERM. The first run downloads
// the Postgres binaries (see control/internal/pgtest).
//
//	devdb -port 4483 -dir .tools/control/db
package main

import (
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/subculture-collective/switch-tv/control/internal/pgtest"
)

func main() {
	port := flag.Uint("port", 4483, "port to listen on")
	dir := flag.String("dir", "", "data directory, kept between runs; a temporary one if empty")
	flag.Parse()

	db, err := pgtest.Start(uint32(*port), *dir)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("devdb: %s", db.URL)
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	<-signals
	if err := db.Stop(); err != nil {
		log.Fatal(err)
	}
}

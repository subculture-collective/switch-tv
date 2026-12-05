// Package pgtest runs a local Postgres for tests and development. It uses
// github.com/fergusstrange/embedded-postgres, which downloads the Postgres
// binaries from Maven Central on first use, checks them against the published
// SHA-256, and caches them in ~/.embedded-postgres-go.
package pgtest

import (
	"fmt"
	"io"
	"os"
	"path/filepath"

	embeddedpostgres "github.com/fergusstrange/embedded-postgres"
)

// DB is a running Postgres.
type DB struct {
	// URL connects to the postgres database as the postgres user.
	URL string

	pg      *embeddedpostgres.EmbeddedPostgres
	cleanup func()
}

// Start runs Postgres 18 on 127.0.0.1:port with its data in dir, which is kept.
// With an empty dir it uses a temporary one that Stop removes.
func Start(port uint32, dir string) (*DB, error) {
	cleanup := func() {}
	if dir == "" {
		tmp, err := os.MkdirTemp("", "pgtest-")
		if err != nil {
			return nil, err
		}
		dir, cleanup = tmp, func() { _ = os.RemoveAll(tmp) }
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	config := embeddedpostgres.DefaultConfig().
		Version(embeddedpostgres.V18).
		Port(port).
		// Each instance gets its own runtime directory: the library empties it on start.
		RuntimePath(filepath.Join(dir, "runtime")).
		DataPath(filepath.Join(dir, "data")).
		StartParameters(map[string]string{"listen_addresses": "127.0.0.1"}).
		Logger(io.Discard)
	pg := embeddedpostgres.NewDatabase(config)
	if err := pg.Start(); err != nil {
		cleanup()
		return nil, fmt.Errorf("start postgres: %w", err)
	}
	return &DB{
		URL:     fmt.Sprintf("postgres://postgres:postgres@127.0.0.1:%d/postgres?sslmode=disable", port),
		pg:      pg,
		cleanup: cleanup,
	}, nil
}

// Stop stops Postgres and removes a temporary data directory.
func (db *DB) Stop() error {
	err := db.pg.Stop()
	db.cleanup()
	return err
}

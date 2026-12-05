package qoe

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"github.com/pressly/goose/v3/lock"
)

//go:embed migrations/*.sql
var migrations embed.FS

// Migrate brings the QoE tables up to date. They have their own version table,
// apart from the account tables' (control/auth).
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	files, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return err
	}
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return err
	}
	store, err := database.NewStore(database.DialectPostgres, "qoe_db_version")
	if err != nil {
		return err
	}
	db := stdlib.OpenDBFromPool(pool)
	defer func() { _ = db.Close() }()
	provider, err := goose.NewProvider("", db, files, goose.WithStore(store), goose.WithSessionLocker(locker))
	if err != nil {
		return err
	}
	if _, err := provider.Up(ctx); err != nil {
		return fmt.Errorf("migrate qoe: %w", err)
	}
	return nil
}

// DB stores batches in Postgres.
type DB struct {
	pool *pgxpool.Pool
}

// NewDB stores batches in pool's database, which Migrate has brought up to date.
func NewDB(pool *pgxpool.Pool) *DB {
	return &DB{pool: pool}
}

var columns = []string{
	"sent_at", "session", "broadcast", "type", "tier", "ms", "target_ms", "reason",
	"rung", "width", "height", "bitrate", "code", "message", "fatal",
}

// Save implements Store.
func (d *DB) Save(ctx context.Context, b Batch) error {
	rows := make([][]any, len(b.Events))
	for i, e := range b.Events {
		rows[i] = []any{
			time.UnixMilli(e.T), b.Session, b.Broadcast, e.Type, e.Tier, e.Ms, e.TargetMs,
			null(e.Reason), null(e.Rung), nullInt(e.Width), nullInt(e.Height), nullInt(e.Bitrate),
			null(e.Code), null(e.Message), e.Fatal,
		}
	}
	_, err := d.pool.CopyFrom(ctx, pgx.Identifier{"qoe_events"}, columns, pgx.CopyFromRows(rows))
	return err
}

// Prune deletes the events received before cutoff and returns how many.
func (d *DB) Prune(ctx context.Context, cutoff time.Time) (int64, error) {
	tag, err := d.pool.Exec(ctx, "DELETE FROM qoe_events WHERE received_at < $1", cutoff)
	return tag.RowsAffected(), err
}

// null and nullInt store a field the event type does not use as NULL.
func null(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func nullInt(n int64) *int64 {
	if n == 0 {
		return nil
	}
	return &n
}

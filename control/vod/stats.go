package vod

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
)

// recordingStat is what is kept about one recording besides its media.
type recordingStat struct {
	views    int
	category string
}

// recordingStats keeps views and categories of recordings in the recording_stats table.
type recordingStats struct {
	db *pgxpool.Pool
}

// WithStats makes lists carry each recording's views and category, and counts plays. Without
// it, they are 0 and empty.
func (h *Handler) WithStats(db *pgxpool.Pool) *Handler {
	h.stats = &recordingStats{db}
	return h
}

// seen notes the recordings of a stream that have no row yet, with the category the stream's
// channel has now (control/channel) if any, and returns the row of each.
func (s *recordingStats) seen(ctx context.Context, broadcast string, ids []string) (map[string]recordingStat, error) {
	_, err := s.db.Exec(ctx,
		`INSERT INTO recording_stats (broadcast, recording, category)
		SELECT $1, id, (
			SELECT nullif(ci.category, '') FROM channel_info ci JOIN users u ON u.id = ci.user_id
			WHERE lower(u.name) || '.hang' = $1)
		FROM unnest($2::text[]) AS id
		ON CONFLICT DO NOTHING`, broadcast, ids)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx,
		`SELECT recording, views, coalesce(category, '') FROM recording_stats
		WHERE broadcast = $1 AND recording = ANY($2)`, broadcast, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := map[string]recordingStat{}
	for rows.Next() {
		var id string
		var stat recordingStat
		if err := rows.Scan(&id, &stat.views, &stat.category); err != nil {
			return nil, err
		}
		found[id] = stat
	}
	return found, rows.Err()
}

// view counts one play of a finished recording.
func (s *recordingStats) view(ctx context.Context, broadcast, recording string) error {
	_, err := s.db.Exec(ctx,
		`INSERT INTO recording_stats (broadcast, recording, views, category)
		VALUES ($1, $2, 1, (
			SELECT nullif(ci.category, '') FROM channel_info ci JOIN users u ON u.id = ci.user_id
			WHERE lower(u.name) || '.hang' = $1))
		ON CONFLICT (broadcast, recording) DO UPDATE SET views = recording_stats.views + 1`, broadcast, recording)
	return err
}

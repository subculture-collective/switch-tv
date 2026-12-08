package vod

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
)

// recordingStat is what is kept about one recording besides its media.
type recordingStat struct {
	views    int
	title    string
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

// channelNow selects the title and category the stream's channel ($1 is its broadcast) has now
// (control/channel), if any. A recording takes them the first time it is listed or played, and
// the list asks for the live recording while its stream is live, so they are the stream's own
// unless the streamer changes them before anyone lists it.
const channelNow = `SELECT nullif(ci.title, '') AS title, nullif(ci.category, '') AS category
	FROM channel_info ci JOIN users u ON u.id = ci.user_id WHERE lower(u.name) || '.hang' = $1`

// seen notes the recordings of a stream that have no row yet, with the title and category the
// stream's channel has now if any, and returns the row of each.
func (s *recordingStats) seen(ctx context.Context, broadcast string, ids []string) (map[string]recordingStat, error) {
	_, err := s.db.Exec(ctx,
		`INSERT INTO recording_stats (broadcast, recording, title, category)
		SELECT $1, id, cur.title, cur.category
		FROM unnest($2::text[]) AS id LEFT JOIN (`+channelNow+`) cur ON true
		ON CONFLICT DO NOTHING`, broadcast, ids)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx,
		`SELECT recording, views, coalesce(title, ''), coalesce(category, '') FROM recording_stats
		WHERE broadcast = $1 AND recording = ANY($2)`, broadcast, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := map[string]recordingStat{}
	for rows.Next() {
		var id string
		var stat recordingStat
		if err := rows.Scan(&id, &stat.views, &stat.title, &stat.category); err != nil {
			return nil, err
		}
		found[id] = stat
	}
	return found, rows.Err()
}

// view counts one play of a finished recording.
func (s *recordingStats) view(ctx context.Context, broadcast, recording string) error {
	_, err := s.db.Exec(ctx,
		`INSERT INTO recording_stats (broadcast, recording, views, title, category)
		SELECT $1, $2, 1, cur.title, cur.category FROM (SELECT 1) one LEFT JOIN (`+channelNow+`) cur ON true
		ON CONFLICT (broadcast, recording) DO UPDATE SET views = recording_stats.views + 1`, broadcast, recording)
	return err
}

package qoe

import (
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ReportOptions chooses the events a report reads.
type ReportOptions struct {
	// From and To bound the receive time.
	From, To time.Time
	// Broadcast is one broadcast's name, or empty for all of them.
	Broadcast string
	// Every adds a table over time with a row per tier for each interval this
	// long; 0 leaves it out.
	Every time.Duration
}

// The events in the window, for one broadcast or all of them ($3 = ”).
const reportEvents = `events AS (
  SELECT * FROM qoe_events
  WHERE received_at >= $1 AND received_at < $2 AND ($3 = '' OR broadcast = $3)
)`

// Per broadcast: the tier each viewer ended on, and why viewers fell back.
const reportTiers = `WITH ` + reportEvents + `,
last AS (
  SELECT DISTINCT ON (session) session, broadcast, tier FROM events
  ORDER BY session, sent_at DESC, id DESC
),
shares AS (
  SELECT broadcast, count(*) AS viewers,
    count(*) FILTER (WHERE tier = 'live') AS on_moq,
    count(*) FILTER (WHERE tier = 'fallback') AS on_hls,
    count(*) FILTER (WHERE tier = 'stage') AS on_stage
  FROM last GROUP BY broadcast
),
reasons AS (
  SELECT broadcast,
    count(DISTINCT session) FILTER (WHERE reason = 'unsupported') AS unsupported,
    count(DISTINCT session) FILTER (WHERE reason = 'timeout') AS timeout,
    count(DISTINCT session) FILTER (WHERE reason = 'error') AS error,
    count(DISTINCT session) FILTER (WHERE reason = 'stalls') AS stalls
  FROM events WHERE type = 'tier' AND tier = 'fallback' GROUP BY broadcast
)
SELECT broadcast, viewers, on_moq, on_hls, on_stage, on_moq::float8 / viewers,
  coalesce(unsupported, 0), coalesce(timeout, 0), coalesce(error, 0), coalesce(stalls, 0)
FROM shares LEFT JOIN reasons USING (broadcast)
ORDER BY viewers DESC, broadcast`

// Per broadcast and tier: startup, latency, rebuffering and fatal errors. A
// latency reading stands for 5 s of playing, the players' reporting interval.
const reportQuality = `WITH ` + reportEvents + `
SELECT broadcast, tier, count(DISTINCT session),
  percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'startup') / 1000,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'startup') / 1000,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'latency') / 1000,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'latency') / 1000,
  percentile_cont(0.99) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'latency') / 1000,
  count(*) FILTER (WHERE type = 'rebuffer'),
  coalesce(sum(ms) FILTER (WHERE type = 'rebuffer'), 0)::float8
    / nullif(coalesce(sum(ms) FILTER (WHERE type = 'rebuffer'), 0)
      + 5000 * count(*) FILTER (WHERE type = 'latency'), 0),
  count(*) FILTER (WHERE type = 'error' AND fatal)
FROM events GROUP BY broadcast, tier
ORDER BY broadcast, tier DESC`

// Per interval of $4 and tier: viewers who played, latency, startup and
// rebuffering.
const reportOverTime = `WITH ` + reportEvents + `
SELECT date_bin($4::interval, received_at, $1) AS start, tier,
  count(DISTINCT session) FILTER (WHERE type = 'latency'),
  percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'latency') / 1000,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'latency') / 1000,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FILTER (WHERE type = 'startup') / 1000,
  coalesce(sum(ms) FILTER (WHERE type = 'rebuffer'), 0)::float8
    / nullif(coalesce(sum(ms) FILTER (WHERE type = 'rebuffer'), 0)
      + 5000 * count(*) FILTER (WHERE type = 'latency'), 0)
FROM events GROUP BY start, tier
ORDER BY start, tier DESC`

// The tiers as viewers know them.
var tierNames = map[string]string{"live": "MoQ", "fallback": "LL-HLS", "stage": "Stage"}

func tierName(tier string) string {
	if name, ok := tierNames[tier]; ok {
		return name
	}
	return tier
}

// WriteReport writes a plain-text report of what players measured in the
// window: the tier each viewer ended on and why they fell back, then startup,
// latency and rebuffering per broadcast and tier, and with Every the same over
// time. It reads the stored events only, so it covers QOE_RETENTION at most.
func WriteReport(ctx context.Context, pool *pgxpool.Pool, w io.Writer, o ReportOptions) error {
	which := "every broadcast"
	if o.Broadcast != "" {
		which = o.Broadcast
	}
	fmt.Fprintf(w, "Player QoE from %s to %s UTC, %s.\n",
		o.From.UTC().Format("2006-01-02 15:04"), o.To.UTC().Format("2006-01-02 15:04"), which)
	args := []any{o.From, o.To, o.Broadcast}

	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	rows, err := pool.Query(ctx, reportTiers, args...)
	if err != nil {
		return err
	}
	n := 0
	err = forEach(rows, func(row pgx.Rows) error {
		var broadcast string
		var viewers, moq, hls, stage, unsupported, timeout, errored, stalls int64
		var share float64
		if err := row.Scan(&broadcast, &viewers, &moq, &hls, &stage, &share,
			&unsupported, &timeout, &errored, &stalls); err != nil {
			return err
		}
		if n == 0 {
			fmt.Fprint(tw, "\nViewers by the tier they ended on, and why they fell back to LL-HLS\n")
			fmt.Fprint(tw, "broadcast\tviewers\tMoQ\tLL-HLS\tStage\tMoQ share\tunsupported\ttimeout\terror\tstalls\n")
		}
		n++
		fmt.Fprintf(tw, "%s\t%d\t%d\t%d\t%d\t%s\t%d\t%d\t%d\t%d\n",
			broadcast, viewers, moq, hls, stage, percent(&share), unsupported, timeout, errored, stalls)
		return nil
	})
	if err != nil {
		return err
	}
	if n == 0 {
		_, err := fmt.Fprintln(w, "No player sent anything in this window.")
		return err
	}

	rows, err = pool.Query(ctx, reportQuality, args...)
	if err != nil {
		return err
	}
	fmt.Fprint(tw, "\nStartup, latency and rebuffering, in seconds\n")
	fmt.Fprint(tw, "broadcast\ttier\tviewers\tstartup p50\tp95\tlatency p50\tp95\tp99\trebuffers\trebuffer ratio\tfatal errors\n")
	err = forEach(rows, func(row pgx.Rows) error {
		var broadcast, tier string
		var viewers, rebuffers, fatal int64
		var startup50, startup95, latency50, latency95, latency99, ratio *float64
		if err := row.Scan(&broadcast, &tier, &viewers, &startup50, &startup95,
			&latency50, &latency95, &latency99, &rebuffers, &ratio, &fatal); err != nil {
			return err
		}
		fmt.Fprintf(tw, "%s\t%s\t%d\t%s\t%s\t%s\t%s\t%s\t%d\t%s\t%d\n",
			broadcast, tierName(tier), viewers, inSeconds(startup50), inSeconds(startup95),
			inSeconds(latency50), inSeconds(latency95), inSeconds(latency99), rebuffers, percent(ratio), fatal)
		return nil
	})
	if err != nil {
		return err
	}

	if o.Every > 0 {
		rows, err = pool.Query(ctx, reportOverTime, append(args, o.Every.String())...)
		if err != nil {
			return err
		}
		fmt.Fprintf(tw, "\nEvery %s, in seconds\n", shortDuration(o.Every))
		fmt.Fprint(tw, "from (UTC)\ttier\tviewers\tlatency p50\tp95\tstartup p50\trebuffer ratio\n")
		err = forEach(rows, func(row pgx.Rows) error {
			var start time.Time
			var tier string
			var viewers int64
			var latency50, latency95, startup50, ratio *float64
			if err := row.Scan(&start, &tier, &viewers, &latency50, &latency95, &startup50, &ratio); err != nil {
				return err
			}
			fmt.Fprintf(tw, "%s\t%s\t%d\t%s\t%s\t%s\t%s\n",
				start.UTC().Format("2006-01-02 15:04"), tierName(tier), viewers,
				inSeconds(latency50), inSeconds(latency95), inSeconds(startup50), percent(ratio))
			return nil
		})
		if err != nil {
			return err
		}
	}
	return tw.Flush()
}

// shortDuration shows d without zero minutes or seconds: 1h, 10m, 1h30m.
func shortDuration(d time.Duration) string {
	s := d.String()
	s, _ = strings.CutSuffix(s, "m0s")
	if s != d.String() {
		s += "m"
	}
	if trimmed, ok := strings.CutSuffix(s, "h0m"); ok {
		s = trimmed + "h"
	}
	return s
}

// forEach calls f for each row, then closes rows.
func forEach(rows pgx.Rows, f func(pgx.Rows) error) error {
	defer rows.Close()
	for rows.Next() {
		if err := f(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// inSeconds shows v to the hundredth, or "-" when there was nothing to measure.
func inSeconds(v *float64) string {
	if v == nil {
		return "-"
	}
	return strconv.FormatFloat(*v, 'f', 2, 64)
}

// percent shows a share to a tenth of a percent, or "-".
func percent(v *float64) string {
	if v == nil {
		return "-"
	}
	return strconv.FormatFloat(*v*100, 'f', 1, 64) + "%"
}

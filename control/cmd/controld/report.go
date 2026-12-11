package main

import (
	"context"
	"errors"
	"flag"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/subculture-collective/zaal/control/qoe"
)

// qoeReport prints the player QoE report (control/README.md#qoe-report) for
// the window and broadcast its flags choose.
func qoeReport(ctx context.Context, db *pgxpool.Pool, args []string) error {
	flags := flag.NewFlagSet("qoe-report", flag.ContinueOnError)
	since := flags.Duration("since", time.Hour, "the window, up to now")
	from := flags.String("from", "", "the window's start, RFC 3339 such as 2026-12-11T19:00:00Z (instead of -since)")
	to := flags.String("to", "", "the window's end, RFC 3339 (default now)")
	broadcast := flags.String("broadcast", "", "one broadcast, such as alice.hang (default all)")
	every := flags.Duration("every", 0, "add a table over time with intervals this long, such as 10m")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() > 0 {
		return errors.New("qoe-report takes flags only")
	}
	o := qoe.ReportOptions{To: time.Now(), Broadcast: *broadcast, Every: *every}
	var err error
	if *to != "" {
		if o.To, err = time.Parse(time.RFC3339, *to); err != nil {
			return err
		}
	}
	o.From = o.To.Add(-*since)
	if *from != "" {
		if o.From, err = time.Parse(time.RFC3339, *from); err != nil {
			return err
		}
	}
	if !o.From.Before(o.To) {
		return errors.New("qoe-report: the window ends before it starts")
	}
	if o.Every < 0 {
		return errors.New("qoe-report: -every must be positive")
	}
	return qoe.WriteReport(ctx, db, os.Stdout, o)
}

package qoe

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

// savePlayers stores what five players sent in the last few milliseconds. One
// stays on MoQ, one times out to LL-HLS, one cannot play MoQ, one stalls, falls
// back and returns, and one takes a front-row seat.
func savePlayers(t *testing.T, db *DB) {
	t.Helper()
	ms := func(n int64) *int64 { return &n }
	tier := func(tier, reason string) Event { return Event{Type: "tier", Tier: tier, Reason: reason} }
	timed := func(kind, tier string, n int64) Event { return Event{Type: kind, Tier: tier, Ms: ms(n)} }
	fatal := true
	for i, player := range []struct {
		broadcast string
		events    []Event
	}{
		{"a.hang", []Event{
			tier("live", "start"), timed("startup", "live", 800),
			timed("latency", "live", 300), timed("latency", "live", 400),
		}},
		{"a.hang", []Event{
			tier("live", "start"), tier("fallback", "timeout"),
			timed("startup", "fallback", 2000), timed("latency", "fallback", 3000),
		}},
		{"b.hang", []Event{
			tier("fallback", "unsupported"), timed("startup", "fallback", 1000),
			timed("latency", "fallback", 2000), timed("rebuffer", "fallback", 5000),
			{Type: "error", Tier: "fallback", Code: "connection", Fatal: &fatal},
		}},
		{"b.hang", []Event{
			tier("live", "start"), timed("rebuffer", "live", 2000),
			tier("fallback", "stalls"), tier("live", "retry"),
		}},
		{"a.hang", []Event{
			tier("live", "start"), timed("startup", "live", 600),
			tier("stage", "seat"), timed("latency", "stage", 200),
		}},
	} {
		for j := range player.events {
			player.events[j].T = time.Now().UnixMilli() + int64(j)
		}
		batch := Batch{Session: fmt.Sprintf("%032d", i), Broadcast: player.broadcast, Events: player.events}
		if err := db.Save(context.Background(), batch); err != nil {
			t.Fatal(err)
		}
	}
}

func TestReport(t *testing.T) {
	pool := testPool(t)
	savePlayers(t, NewDB(pool))
	now := time.Now()
	report := func(o ReportOptions) string {
		t.Helper()
		if o.From.IsZero() {
			o.From, o.To = now.Add(-time.Hour), now.Add(time.Minute)
		}
		var out bytes.Buffer
		if err := WriteReport(context.Background(), pool, &out, o); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}

	got := report(ReportOptions{Every: time.Hour})
	// The window's start begins the one interval; it differs from run to run.
	got = strings.ReplaceAll(got, now.Add(-time.Hour).UTC().Format("2006-01-02 15:04"), "START")
	for _, want := range []string{`
Viewers by the tier they ended on, and why they fell back to LL-HLS
broadcast  viewers  MoQ  LL-HLS  Stage  MoQ share  unsupported  timeout  error  stalls
a.hang     3        1    1       1      33.3%      0            1        0      0
b.hang     2        1    1       0      50.0%      1            0        0      1
`, `
Startup, latency and rebuffering, in seconds
broadcast  tier    viewers  startup p50  p95   latency p50  p95   p99   rebuffers  rebuffer ratio  fatal errors
a.hang     Stage   1        -            -     0.20         0.20  0.20  0          0.0%            0
a.hang     MoQ     3        0.70         0.79  0.35         0.40  0.40  0          0.0%            0
a.hang     LL-HLS  1        2.00         2.00  3.00         3.00  3.00  0          0.0%            0
b.hang     MoQ     1        -            -     -            -     -     1          100.0%          0
b.hang     LL-HLS  2        1.00         1.00  2.00         2.00  2.00  1          50.0%           1
`, `
Every 1h, in seconds
from (UTC)        tier    viewers  latency p50  p95   startup p50  rebuffer ratio
START  Stage   1        0.20         0.20  -            0.0%
START  MoQ     1        0.35         0.40  0.70         16.7%
START  LL-HLS  2        2.50         2.95  1.50         33.3%
`} {
		if !strings.Contains(got, want) {
			t.Errorf("no%s\nin\n%s", want, got)
		}
	}

	// One broadcast.
	got = report(ReportOptions{Broadcast: "b.hang"})
	if !strings.Contains(got, ", b.hang.\n") || strings.Contains(got, "a.hang") || !strings.Contains(got, "\nb.hang     LL-HLS") {
		t.Errorf("b.hang only:\n%s", got)
	}
	if strings.Contains(got, "Every") {
		t.Errorf("a table over time without Every:\n%s", got)
	}
	// A name that tries to leave its quotes is only a name, and a window with
	// nothing in it says so.
	for _, o := range []ReportOptions{
		{Broadcast: "'x'' OR true --'"},
		{From: now.Add(-2 * time.Hour), To: now.Add(-time.Hour)},
	} {
		if got := report(o); !strings.HasSuffix(got, "\nNo player sent anything in this window.\n") {
			t.Errorf("%+v:\n%s", o, got)
		}
	}
}

func TestShortDuration(t *testing.T) {
	for d, want := range map[time.Duration]string{
		time.Hour: "1h", 10 * time.Minute: "10m", 90 * time.Minute: "1h30m", 90 * time.Second: "1m30s",
	} {
		if got := shortDuration(d); got != want {
			t.Errorf("%v: %q, want %q", d, got, want)
		}
	}
}

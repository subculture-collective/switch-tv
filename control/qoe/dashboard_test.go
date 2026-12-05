package qoe

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The Grafana dashboard that reads the stored events. Go does not see changes
// outside the module when it caches results, so the Makefile runs this uncached.
const dashboardPath = "../../deploy/monitoring/qoe-dashboard.json"

type dashboard struct {
	Templating struct {
		List []struct {
			Name     string `json:"name"`
			Type     string `json:"type"`
			Query    string `json:"query"`
			AllValue string `json:"allValue"`
		} `json:"list"`
	} `json:"templating"`
	Panels []struct {
		Title   string `json:"title"`
		Targets []struct {
			RawSQL string `json:"rawSql"`
		} `json:"targets"`
	} `json:"panels"`
}

// run fills in what Grafana would, for the last hour and one broadcast (or
// the "All" value), and returns each row as "column=value ..." text.
func run(t *testing.T, pool *pgxpool.Pool, sql, broadcast string) []string {
	t.Helper()
	sql = strings.NewReplacer(
		"$__timeFilter(received_at)", "received_at BETWEEN now() - interval '1 hour' AND now()",
		"$__timeGroupAlias(received_at, $__interval)",
		`to_timestamp(floor(extract(epoch FROM received_at) / 3600) * 3600) AS "time"`,
		"${broadcast:sqlstring}", broadcast,
	).Replace(sql)
	rows, err := pool.Query(context.Background(), sql)
	if err != nil {
		t.Fatalf("%v\n%s", err, sql)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (string, error) {
		values, err := row.Values()
		if err != nil {
			return "", err
		}
		var fields []string
		for i, f := range row.FieldDescriptions() {
			if _, isTime := values[i].(time.Time); !isTime {
				fields = append(fields, fmt.Sprintf("%s=%v", f.Name, values[i]))
			}
		}
		return strings.Join(fields, " "), nil
	})
	if err != nil {
		t.Fatalf("%v\n%s", err, sql)
	}
	return out
}

func TestDashboardQueries(t *testing.T) {
	data, err := os.ReadFile(dashboardPath)
	if err != nil {
		t.Fatal(err)
	}
	var d dashboard
	if err := json.Unmarshal(data, &d); err != nil {
		t.Fatal(err)
	}
	pool := testPool(t)
	db := NewDB(pool)
	ms := func(n int64) *int64 { return &n }
	tier := func(tier, reason string) Event { return Event{Type: "tier", Tier: tier, Reason: reason} }
	timed := func(kind, tier string, n int64) Event { return Event{Type: kind, Tier: tier, Ms: ms(n)} }
	fatal := true
	// Five players: one stays on MoQ, one times out to LL-HLS, one cannot play
	// MoQ, one stalls, falls back and returns, and one takes a front-row seat.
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

	var all string
	for _, v := range d.Templating.List {
		if v.Name != "broadcast" {
			continue
		}
		all = v.AllValue
		if got := run(t, pool, v.Query, all); !slices.Equal(got, []string{"broadcast=a.hang", "broadcast=b.hang"}) {
			t.Errorf("broadcasts: %q", got)
		}
	}

	want := map[string][]string{
		"Viewers by tier":       {"live=2 fallback=2 stage=1"},
		"MoQ share of viewers":  {"on MoQ=0.4"},
		"Why viewers fell back": {"reason=stalls viewers=1", "reason=timeout viewers=1", "reason=unsupported viewers=1"},
		"Tier share and fallback reasons per stream": {
			"broadcast=a.hang viewers=3 on MoQ=1 on LL-HLS=1 on Stage=1 MoQ share=0.3333333333333333 unsupported=0 timeout=1 error=0 stalls=0",
			"broadcast=b.hang viewers=2 on MoQ=1 on LL-HLS=1 on Stage=0 MoQ share=0.5 unsupported=1 timeout=0 error=0 stalls=1",
		},
		"Startup, latency and rebuffering per stream and tier": {
			"broadcast=a.hang tier=stage viewers=1 startup p50=<nil> startup p95=<nil> latency p50=0.2 latency p95=0.2 latency p99=0.2 rebuffers=0 rebuffer ratio=0 fatal errors=0",
			"broadcast=a.hang tier=live viewers=3 startup p50=0.7 startup p95=0.79 latency p50=0.35 latency p95=0.395 latency p99=0.399 rebuffers=0 rebuffer ratio=0 fatal errors=0",
			"broadcast=a.hang tier=fallback viewers=1 startup p50=2 startup p95=2 latency p50=3 latency p95=3 latency p99=3 rebuffers=0 rebuffer ratio=0 fatal errors=0",
			// 5 s rebuffering against one 5 s reading of playing.
			"broadcast=b.hang tier=live viewers=1 startup p50=<nil> startup p95=<nil> latency p50=<nil> latency p95=<nil> latency p99=<nil> rebuffers=1 rebuffer ratio=1 fatal errors=0",
			"broadcast=b.hang tier=fallback viewers=2 startup p50=1 startup p95=1 latency p50=2 latency p95=2 latency p99=2 rebuffers=1 rebuffer ratio=0.5 fatal errors=1",
		},
	}
	for _, p := range d.Panels {
		if len(p.Targets) == 0 {
			t.Errorf("%s: no query", p.Title)
			continue
		}
		got := run(t, pool, p.Targets[0].RawSQL, all)
		if len(got) == 0 {
			t.Errorf("%s: no rows", p.Title)
		}
		if expected, ok := want[p.Title]; ok {
			if !slices.Equal(got, expected) {
				t.Errorf("%s:\n got %q\nwant %q", p.Title, got, expected)
			}
			delete(want, p.Title)
		}
		// A broadcast name is a client's to choose: one that tries to leave the
		// quotes matches nothing.
		for _, row := range run(t, pool, p.Targets[0].RawSQL, "'x'' OR true --'") {
			// The two totals still answer, with nothing counted.
			if row != "on MoQ=<nil>" && row != "live=0 fallback=0 stage=0" {
				t.Errorf("%s: a row for a broadcast that does not exist: %q", p.Title, row)
			}
		}
	}
	for title := range want {
		t.Errorf("no panel %q", title)
	}
}

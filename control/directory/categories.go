package directory

import (
	"cmp"
	"context"
	"log"
	"net/http"
	"slices"
	"strings"

	"github.com/subculture-collective/zaal/control/channel"
)

// Category is a category that live channels stream under now. Name is as the
// most watched of those channels spells it; spellings that differ only in case
// or spacing count as one category, whose Slug is channel.CategorySlug.
type Category struct {
	Name     string `json:"name"`
	Slug     string `json:"slug"`
	Channels int    `json:"channels"`
	Viewers  int    `json:"viewers"`
}

// liveCategories counts the live channels and their viewers per category. Channels with no
// category are left out. The most watched category comes first.
func liveCategories(live []Channel) []Category {
	bySlug := map[string]*Category{}
	// live is most watched first, so the first spelling met is the most watched one's.
	for _, c := range live {
		slug := channel.CategorySlug(c.Category)
		if slug == "" {
			continue
		}
		cat := bySlug[slug]
		if cat == nil {
			cat = &Category{Name: strings.Join(strings.Fields(c.Category), " "), Slug: slug}
			bySlug[slug] = cat
		}
		cat.Channels++
		cat.Viewers += c.Viewers
	}
	cats := make([]Category, 0, len(bySlug))
	for _, cat := range bySlug {
		cats = append(cats, *cat)
	}
	slices.SortFunc(cats, func(a, b Category) int {
		return cmp.Or(cmp.Compare(b.Viewers, a.Viewers), cmp.Compare(b.Channels, a.Channels), cmp.Compare(a.Slug, b.Slug))
	})
	return cats
}

// categoryList answers GET /api/categories with the categories that have a live channel, the
// most watched first, each with its live channel count and viewers.
func (d *Directory) categoryList(w http.ResponseWriter, r *http.Request) {
	live, err := d.live(r.Context())
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "cannot tell what is live now; try again"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"categories": liveCategories(live)})
}

// categories returns the categories whose name contains needle: those a channel has set or a
// recording was made under, each once however it is spelled, with the live channels and viewers
// it has now. Names that start with the query come first, then the most watched, then by slug.
func (d *Directory) categories(ctx context.Context, needle string, limit int) ([]CategoryMatch, error) {
	rows, err := d.cfg.DB.Query(ctx, `SELECT category, count(*) FROM (
			SELECT category FROM channel_info UNION ALL SELECT category FROM recording_stats) known
		WHERE category <> '' AND strpos(lower(category), $1) > 0
		GROUP BY category`, needle)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// Of the spellings of one category, the one in use most often names it.
	type spelling struct {
		name string
		uses int64
	}
	best := map[string]spelling{}
	for rows.Next() {
		var name string
		var uses int64
		if err := rows.Scan(&name, &uses); err != nil {
			return nil, err
		}
		name = strings.Join(strings.Fields(name), " ")
		slug := channel.CategorySlug(name)
		if cur, ok := best[slug]; slug != "" && (!ok || uses > cur.uses || (uses == cur.uses && name < cur.name)) {
			best[slug] = spelling{name, uses}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// What is live is a shared reading that may fail; the match then shows no live counts.
	live, err := d.live(ctx)
	if err != nil {
		log.Printf("directory: search categories without live counts: %v", err)
	}
	counts := map[string]Category{}
	for _, c := range liveCategories(live) {
		counts[c.Slug] = c
	}
	matches := make([]CategoryMatch, 0, len(best))
	for slug, s := range best {
		match := CategoryMatch{Name: s.name, Slug: slug}
		if c, ok := counts[slug]; ok {
			// The spelling live channels use names it while it is live.
			match.Name, match.Channels, match.Viewers = c.Name, c.Channels, c.Viewers
		}
		matches = append(matches, match)
	}
	starts := func(m CategoryMatch) bool { return strings.HasPrefix(strings.ToLower(m.Name), needle) }
	slices.SortFunc(matches, func(a, b CategoryMatch) int {
		if starts(a) != starts(b) {
			if starts(a) {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(b.Viewers, a.Viewers), cmp.Compare(a.Slug, b.Slug))
	})
	if len(matches) > limit {
		matches = matches[:limit]
	}
	return matches, nil
}

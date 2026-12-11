package chat

import (
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"testing"
)

func TestNameColorIsPickedFromTheUserID(t *testing.T) {
	seen := map[string]bool{}
	for i := range 200 {
		id := "user-" + strconv.Itoa(i)
		color := colorFor(id)
		if !slices.Contains(nameColors, color) || colorFor(id) != color {
			t.Fatalf("colorFor(%q) = %q, then %q", id, color, colorFor(id))
		}
		seen[color] = true
	}
	if len(seen) != len(nameColors) {
		t.Errorf("200 users got %d colours, want all %d", len(seen), len(nameColors))
	}
	// Pinned: a change of hash or palette recolours everyone.
	if got := colorFor("0b7f6a52-4f0e-4f8e-9d3c-1f2a7c9d8e10"); got != "red" {
		t.Errorf("colorFor of a known ID = %q, want red", got)
	}
}

func TestBadgesComeFromTheRole(t *testing.T) {
	for role, want := range map[string][]string{
		"viewer": {}, "": {}, "streamer": {"streamer"}, "moderator": {"moderator"}, "admin": {"admin"},
	} {
		if got := badgesFor(role); got == nil || !slices.Equal(got, want) {
			t.Errorf("badgesFor(%q) = %#v, want %#v", role, got, want)
		}
	}
}

func TestOlderMessagesAreCompleted(t *testing.T) {
	old := Message{UserID: "user-ann"}
	old.complete()
	if old.Color != colorFor("user-ann") || old.Badges == nil || len(old.Badges) != 0 {
		t.Errorf("completed = %#v", old)
	}
}

// Chat sits on --felt (the pop-out page and theater mode) and --board (beside
// the video), so every name colour must read on both in every theme.
func TestNameColorsReadOnEveryTheme(t *testing.T) {
	css, err := os.ReadFile("../../web/src/styles/zaal.css")
	if err != nil {
		t.Fatal(err)
	}
	for theme, selector := range map[string]string{
		"light":       `:root`,
		"system dark": `:root:not([data-theme])`,
		"dark":        `:root[data-theme="dark"]`,
		"violet":      `:root[data-theme="violet"]`,
	} {
		block := regexp.MustCompile(`(?m)^\s*` + regexp.QuoteMeta(selector) + ` \{([^}]*)\}`).FindSubmatch(css)
		if block == nil {
			t.Fatalf("%s: no %s block", theme, selector)
		}
		tokens := map[string]string{}
		for _, token := range regexp.MustCompile(`--([a-z-]+): (#[0-9a-f]{6});`).FindAllSubmatch(block[1], -1) {
			tokens[string(token[1])] = string(token[2])
		}
		for _, background := range []string{"felt", "board"} {
			for _, color := range nameColors {
				text, behind := tokens["name-"+color], tokens[background]
				if text == "" || behind == "" {
					t.Fatalf("%s: --name-%s %q on --%s %q", theme, color, text, background, behind)
				}
				if got := contrast(t, text, behind); got < 4.5 {
					t.Errorf("%s: --name-%s %s on --%s %s is %.2f:1, want 4.5:1", theme, color, text, background, behind, got)
				}
			}
		}
	}
}

// contrast is the WCAG contrast ratio of two #rrggbb colours.
func contrast(t *testing.T, a, b string) float64 {
	t.Helper()
	luminance := func(hex string) float64 {
		n, err := strconv.ParseUint(hex[1:], 16, 32)
		if err != nil {
			t.Fatal(err)
		}
		var sum float64
		for i, weight := range []float64{0.2126, 0.7152, 0.0722} {
			c := float64(n>>(16-8*i)&0xff) / 255
			if c <= 0.04045 {
				c /= 12.92
			} else {
				c = math.Pow((c+0.055)/1.055, 2.4)
			}
			sum += weight * c
		}
		return sum
	}
	low, high := luminance(a), luminance(b)
	if low > high {
		low, high = high, low
	}
	return (high + 0.05) / (low + 0.05)
}

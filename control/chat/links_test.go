package chat

import "testing"

func TestHasLink(t *testing.T) {
	for text, want := range map[string]bool{
		"see https://example.com/a":     true,
		"ftp://files":                   true,
		"go to www.example":             true,
		"example.com":                   true,
		"try bit.ly/xyz":                true,
		"ＥＸＡＭＰＬＥ．ＣＯＭ":                   true, // full-width
		"exa​mple.com":                  true, // invisible character
		"sub.domain.example.co.uk/path": true,
		"no link here":                  false,
		"e.g. this, i.e. that":          false,
		"version 1.2.3":                 false,
		"the end.":                      false,
		"example . com":                 false, // spaced out: gets past
	} {
		if got := hasLink(text); got != want {
			t.Errorf("hasLink(%q) = %v, want %v", text, got, want)
		}
	}
}

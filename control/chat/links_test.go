package chat

import "testing"

func TestHasLink(t *testing.T) {
	for _, test := range []struct {
		text string
		want bool
	}{
		{"see https://example.com/a", true},
		{"ftp://files", true},
		{"go to www.example", true},
		{"example.com", true},
		{"Example.COM!", true},
		{"try bit.ly/xyz", true},
		{"watch youtu.be/abc", true},
		{"join discord.gg/abc", true},
		{"sub.domain.example.co.uk/path", true},
		{"ＥＸＡＭＰＬＥ．ＣＯＭ", true},       // full-width
		{"exa\u200bmple.com", true}, // invisible character
		{"example . com", true},
		{"go to example  .  net now", true},
		{"example\u00a0.\u00a0com", true}, // non-breaking spaces
		{"example dot com", true},
		{"Example DOT Com", true},
		{"example dot co dot uk", true},
		{"example . co . uk", true},
		{"no link here", false},
		{"we use node.js and vue.js", false},
		{"e.g. this, i.e. that", false},
		{"e . g . this", false},
		{"version 1.2.3", false},
		{"v2.0.1-rc.1 is out", false},
		{"open main.go and README.md", false},
		{"example.company", false},
		{"the end.", false},
		{"the end. Come on", false},
		{"wait . to be fair", false},
		{"put a dot to mark it", false},
		{"dot com", false},
		{"a polka dot comforter", false},
	} {
		if got := hasLink(test.text); got != test.want {
			t.Errorf("hasLink(%q) = %v, want %v", test.text, got, test.want)
		}
	}
}

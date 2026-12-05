package chat

import (
	"fmt"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// blocklist holds terms in the form fold produces.
type blocklist []string

// newBlocklist takes words and phrases. A term matches whole words, whatever
// their case or punctuation, so "ass" does not block "class".
func newBlocklist(terms []string) (blocklist, error) {
	var list blocklist
	for _, term := range terms {
		folded := fold(term)
		if folded == "  " {
			return nil, fmt.Errorf("blocklist term %q has no letters or digits", term)
		}
		list = append(list, folded)
	}
	return list, nil
}

func (b blocklist) matches(text string) bool {
	folded := fold(text)
	for _, term := range b {
		if strings.Contains(folded, term) {
			return true
		}
	}
	return false
}

// fold reduces text to its lowercase words, separated and surrounded by single
// spaces. Compatibility forms, such as full-width letters, count as the plain
// ones, and invisible characters inside a word are ignored.
func fold(text string) string {
	text = strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		return unicode.ToLower(r)
	}, norm.NFKC.String(text))
	words := strings.FieldsFunc(text, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsNumber(r) && !unicode.IsMark(r)
	})
	return " " + strings.Join(words, " ") + " "
}

package jsutil

import (
	"slices"
	"testing"
	"unicode/utf16"
)

func TestU16ConversionsMatchStdlib(t *testing.T) {
	strs := []string{"", "abc", "héllo wörld", "emoji 😀 pair", "\xff\xfe bad utf8", "日本語 «x»"}
	for _, s := range strs {
		if got, want := ToU16(s), U16(utf16.Encode([]rune(s))); !slices.Equal(got, want) {
			t.Fatalf("ToU16(%q) = %v, want %v", s, got, want)
		}
	}
	units := []U16{{}, {0x61}, {0xD83D, 0xDE00}, {0xD83D}, {0xDE00, 0x61}, {0x61, 0xD83D, 0x62}, {0xDBFF, 0xDFFF}, {0xD800, 0xD800, 0xDC00}}
	for _, u := range units {
		if got, want := u.String(), string(utf16.Decode(u)); got != want {
			t.Fatalf("String(%v) = %q, want %q", u, got, want)
		}
	}
}

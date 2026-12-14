// Package jsutil reproduces the JavaScript string semantics that the Node
// session index relies on (UTF-16 lengths and slicing, the Unicode-wide `\s`
// class, Number() coercion and toFixed rounding), so Go output matches Node
// byte for byte where it matters to callers.
package jsutil

import (
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// U16 is a JavaScript string: a sequence of UTF-16 code units. It may hold
// lone surrogates (JS slicing can split a pair); MarshalJSON escapes them the
// way JSON.stringify does, so JS consumers see identical strings.
type U16 []uint16

// ToU16 converts a Go (UTF-8) string to UTF-16 code units.
// Same result as utf16.Encode([]rune(s)) (invalid UTF-8 -> U+FFFD) without
// the intermediate rune slice.
func ToU16(s string) U16 {
	out := make(U16, 0, len(s))
	for _, r := range s {
		out = utf16.AppendRune(out, r)
	}
	return out
}

// String decodes to UTF-8; lone surrogates become U+FFFD. Same result as
// string(utf16.Decode(u)) without the intermediate rune slice.
func (u U16) String() string {
	buf := make([]byte, 0, len(u)+len(u)/2)
	for i := 0; i < len(u); i++ {
		c := rune(u[i])
		switch {
		case c < 0xD800 || c > 0xDFFF:
			buf = utf8.AppendRune(buf, c)
		case c < 0xDC00 && i+1 < len(u) && u[i+1] >= 0xDC00 && u[i+1] <= 0xDFFF:
			buf = utf8.AppendRune(buf, utf16.DecodeRune(c, rune(u[i+1])))
			i++
		default:
			buf = utf8.AppendRune(buf, utf8.RuneError)
		}
	}
	return string(buf)
}

// Len is the JS `.length`.
func Len(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

const hexdigits = "0123456789abcdef"

// MarshalJSON mirrors JSON.stringify for strings (well-formed JSON.stringify,
// ES2019+): lone surrogates are emitted as \uXXXX escapes.
func (u U16) MarshalJSON() ([]byte, error) {
	out := make([]byte, 0, len(u)+2)
	out = append(out, '"')
	for i := 0; i < len(u); i++ {
		c := u[i]
		switch {
		case c == '"':
			out = append(out, '\\', '"')
		case c == '\\':
			out = append(out, '\\', '\\')
		case c == '\n':
			out = append(out, '\\', 'n')
		case c == '\r':
			out = append(out, '\\', 'r')
		case c == '\t':
			out = append(out, '\\', 't')
		case c == '\b':
			out = append(out, '\\', 'b')
		case c == '\f':
			out = append(out, '\\', 'f')
		case c < 0x20:
			out = append(out, '\\', 'u', '0', '0', hexdigits[c>>4], hexdigits[c&0xf])
		case c >= 0xD800 && c <= 0xDBFF && i+1 < len(u) && u[i+1] >= 0xDC00 && u[i+1] <= 0xDFFF:
			r := utf16.DecodeRune(rune(c), rune(u[i+1]))
			out = utf8.AppendRune(out, r)
			i++
		case c >= 0xD800 && c <= 0xDFFF:
			out = append(out, '\\', 'u', hexdigits[c>>12], hexdigits[(c>>8)&0xf], hexdigits[(c>>4)&0xf], hexdigits[c&0xf])
		default:
			out = utf8.AppendRune(out, rune(c))
		}
	}
	out = append(out, '"')
	return out, nil
}

// IsJSSpace reports whether r is in the ECMAScript `\s` class
// (WhiteSpace + LineTerminator).
func IsJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

// JSSpaceClass is `\s` as an RE2 character-class body.
const JSSpaceClass = `\t\n\x{0B}\f\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}`

// CollapseSpace is s.replace(/\s+/g, " ").
func CollapseSpace(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for _, r := range s {
		if IsJSSpace(r) {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		b.WriteRune(r)
	}
	return b.String()
}

// Trim is String.prototype.trim.
func Trim(s string) string { return strings.TrimFunc(s, IsJSSpace) }

// TrimEnd is String.prototype.trimEnd.
func TrimEnd(s string) string { return strings.TrimRightFunc(s, IsJSSpace) }

// U16TrimEnd trims JS whitespace from the end of a UTF-16 string.
func U16TrimEnd(u U16) U16 {
	end := len(u)
	for end > 0 {
		c := u[end-1]
		if c >= 0xD800 && c <= 0xDFFF {
			break // no JS whitespace lives outside the BMP
		}
		if !IsJSSpace(rune(c)) {
			break
		}
		end--
	}
	return u[:end]
}

// Slice is s.slice(start, end) in UTF-16 units, clamped like JS.
func (u U16) Slice(start, end int) U16 {
	if start < 0 {
		start = 0
	}
	if end > len(u) {
		end = len(u)
	}
	if start >= end {
		return U16{}
	}
	return u[start:end]
}

// SliceStr returns s.slice(0, n) of a Go string as a Go string.
func SliceStr(s string, n int) string {
	u := ToU16(s)
	if n >= len(u) {
		return s
	}
	return u.Slice(0, n).String()
}

// Concat joins UTF-16 strings.
func Concat(parts ...U16) U16 {
	n := 0
	for _, p := range parts {
		n += len(p)
	}
	out := make(U16, 0, n)
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// Number mirrors JS Number(string) coercion. ok=false means NaN.
func Number(s string) (float64, bool) {
	t := Trim(s)
	if t == "" {
		return 0, true
	}
	switch t {
	case "Infinity", "+Infinity":
		return math.Inf(1), true
	case "-Infinity":
		return math.Inf(-1), true
	}
	if len(t) > 2 && t[0] == '0' {
		base := 0
		switch t[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			n, err := strconv.ParseUint(t[2:], base, 64)
			if err != nil {
				return math.NaN(), false
			}
			return float64(n), true
		}
	}
	for _, c := range t {
		if !(c >= '0' && c <= '9' || c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') {
			return math.NaN(), false
		}
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil {
		return math.NaN(), false
	}
	return f, true
}

// ToFixed mirrors Number(x.toFixed(d)).
func ToFixed(x float64, d int) float64 {
	f, _ := strconv.ParseFloat(strconv.FormatFloat(x, 'f', d, 64), 64)
	return f
}

func isSpaceUnit(c uint16) bool {
	if c >= 0xD800 && c <= 0xDFFF {
		return false
	}
	return IsJSSpace(rune(c))
}

// U16CollapseSpace is s.replace(/\s+/g, " ") on UTF-16 units.
func U16CollapseSpace(u U16) U16 {
	out := make(U16, 0, len(u))
	in := false
	for _, c := range u {
		if isSpaceUnit(c) {
			if !in {
				out = append(out, ' ')
				in = true
			}
			continue
		}
		in = false
		out = append(out, c)
	}
	return out
}

// U16Trim is String.prototype.trim on UTF-16 units.
func U16Trim(u U16) U16 {
	s, e := 0, len(u)
	for s < e && isSpaceUnit(u[s]) {
		s++
	}
	for e > s && isSpaceUnit(u[e-1]) {
		e--
	}
	return u[s:e]
}

// HasPrefix / HasSuffix on UTF-16.
func (u U16) HasPrefix(p U16) bool {
	if len(p) > len(u) {
		return false
	}
	for i := range p {
		if u[i] != p[i] {
			return false
		}
	}
	return true
}

func (u U16) HasSuffix(p U16) bool {
	if len(p) > len(u) {
		return false
	}
	off := len(u) - len(p)
	for i := range p {
		if u[off+i] != p[i] {
			return false
		}
	}
	return true
}

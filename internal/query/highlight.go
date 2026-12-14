package query

import (
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
)

// HighlightSpan offsets are UTF-16 code unit indices into the plain snippet
// (with «» markers stripped), matching JS string indexing.
type HighlightSpan struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

var (
	markOpen  = jsutil.ToU16("«")[0]
	markClose = jsutil.ToU16("»")[0]
	ellipsis  = jsutil.ToU16("…")
)

// ComputeHighlightSpans strips «» markers into plain text + UTF-16 spans.
func ComputeHighlightSpans(src jsutil.U16) (jsutil.U16, []HighlightSpan) {
	plain := make(jsutil.U16, 0, len(src))
	spans := []HighlightSpan{}
	open := -1
	for _, ch := range src {
		if ch == markOpen {
			if open < 0 {
				open = len(plain)
			}
			continue
		}
		if ch == markClose {
			if open >= 0 && len(plain) > open {
				spans = append(spans, HighlightSpan{open, len(plain)})
			}
			open = -1
			continue
		}
		plain = append(plain, ch)
	}
	if open >= 0 && len(plain) > open {
		spans = append(spans, HighlightSpan{open, len(plain)})
	}
	return plain, spans
}

// MarkHighlightSpans re-inserts «» markers.
func MarkHighlightSpans(plain jsutil.U16, spans []HighlightSpan) jsutil.U16 {
	out := make(jsutil.U16, 0, len(plain)+2*len(spans))
	last := 0
	for _, h := range spans {
		if h.Start < last || h.End <= h.Start {
			continue
		}
		out = append(out, plain.Slice(last, h.Start)...)
		out = append(out, markOpen)
		out = append(out, plain.Slice(h.Start, h.End)...)
		out = append(out, markClose)
		last = h.End
	}
	return append(out, plain.Slice(last, len(plain))...)
}

// Snippet is a clamped «»-marked excerpt.
type Snippet struct {
	Snippet    jsutil.U16
	Plain      jsutil.U16
	Highlights []HighlightSpan
	Hit        bool
}

// ClampMarkedSnippet clamps a marked snippet to max UTF-16 units centered on the first hit.
func ClampMarkedSnippet(marked jsutil.U16, max int) Snippet {
	flat := jsutil.U16Trim(jsutil.U16CollapseSpace(marked))
	plain, hl := ComputeHighlightSpans(flat)
	if len(plain) <= max {
		return Snippet{Snippet: flat, Plain: plain, Highlights: hl}
	}
	first := 0
	if len(hl) > 0 {
		first = hl[0].Start
	}
	start := first - max/3
	if v := len(plain) - max; v < start {
		start = v
	}
	if start < 0 {
		start = 0
	}
	end := start + max
	if end > len(plain) {
		end = len(plain)
	}
	var pre, suf jsutil.U16
	if start > 0 && !plain.Slice(0, start).HasSuffix(ellipsis) {
		pre = ellipsis
	}
	if end < len(plain) && !plain.Slice(end, len(plain)).HasPrefix(ellipsis) {
		suf = ellipsis
	}
	bs := start + len(pre)
	be := end - len(suf)
	body := plain.Slice(bs, be)
	shift := start + len(pre) - len(pre)
	spans := []HighlightSpan{}
	for _, h := range hl {
		s := h.Start - shift
		e := h.End - shift
		if s < len(pre) {
			s = len(pre)
		}
		if e > len(pre)+len(body) {
			e = len(pre) + len(body)
		}
		if e > s {
			spans = append(spans, HighlightSpan{s, e})
		}
	}
	p := jsutil.Concat(pre, body, suf)
	return Snippet{Snippet: MarkHighlightSpans(p, spans), Plain: p, Highlights: spans}
}

// Compiling the Unicode-folded highlight regex dominated search allocations
// (one compile per snippet). Patterns depend only on the query terms, so a
// tiny bounded cache shared across requests removes that cost.
const regexCacheMax = 64

var (
	regexCacheMu sync.Mutex
	regexCache   = map[string]*regexp.Regexp{}
)

func cachedRegexp(pattern string) *regexp.Regexp {
	regexCacheMu.Lock()
	defer regexCacheMu.Unlock()
	if re, ok := regexCache[pattern]; ok {
		return re
	}
	if len(regexCache) >= regexCacheMax {
		clear(regexCache)
	}
	re := regexp.MustCompile(pattern)
	regexCache[pattern] = re
	return re
}

func isLN(r rune) bool { return unicode.IsLetter(r) || unicode.IsNumber(r) }

func splitWordPieces(w string) []string {
	return strings.FieldsFunc(w, func(r rune) bool { return !isLN(r) })
}

// HighlightTerms marks query term occurrences with «», clamped to max chars.
// Non-exact terms match as word prefixes (not preceded by a letter/number,
// extended over trailing word chars); substring mode matches anywhere.
func HighlightTerms(text string, terms []Term, max int, substring bool) Snippet {
	flat := jsutil.U16Trim(jsutil.U16CollapseSpace(jsutil.ToU16(text)))
	var words []string
	for _, t := range terms {
		if w := jsutil.Trim(t.Text); w != "" {
			words = append(words, w)
		}
	}
	fallback := func() Snippet {
		s := ClampMarkedSnippet(flat.Slice(0, max*2), max)
		return s
	}
	if len(flat) == 0 || len(words) == 0 {
		return fallback()
	}
	sort.SliceStable(words, func(i, j int) bool { return jsutil.Len(words[i]) > jsutil.Len(words[j]) })
	var alts []string
	for _, w := range words {
		pieces := splitWordPieces(w)
		for i := range pieces {
			pieces[i] = regexp.QuoteMeta(pieces[i])
		}
		if a := strings.Join(pieces, `[^\p{L}\p{N}]+`); a != "" {
			alts = append(alts, a)
		}
	}
	if len(alts) == 0 {
		return fallback()
	}
	body := "(?:" + strings.Join(alts, "|") + ")"
	pattern := "(?i)" + body
	if !substring {
		pattern += `[\p{L}\p{N}_]*`
	}
	re := cachedRegexp(pattern)
	s := flat.String()
	var out strings.Builder
	last := 0
	hit := false
	pos := 0
	for pos <= len(s) {
		loc := re.FindStringIndex(s[pos:])
		if loc == nil {
			break
		}
		ms, me := pos+loc[0], pos+loc[1]
		if me == ms {
			_, sz := utf8.DecodeRuneInString(s[ms:])
			pos = ms + max1(sz)
			continue
		}
		if !substring && ms > 0 {
			prev, _ := utf8.DecodeLastRuneInString(s[:ms])
			if isLN(prev) {
				// Lookbehind (?<![\p{L}\p{N}]) failed: retry one char later.
				_, sz := utf8.DecodeRuneInString(s[ms:])
				pos = ms + max1(sz)
				continue
			}
		}
		hit = true
		out.WriteString(s[last:ms])
		out.WriteString("«")
		out.WriteString(s[ms:me])
		out.WriteString("»")
		last = me
		pos = me
	}
	out.WriteString(s[last:])
	res := ClampMarkedSnippet(jsutil.ToU16(out.String()), max)
	res.Hit = hit
	return res
}

func max1(n int) int {
	if n < 1 {
		return 1
	}
	return n
}

package query

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// Natural-language query support. Mirrors mod/pilot/model.js
// (contentTerms, isSoftTerm, stemTerm, buildQuorum, quorumMask).

// stopwords are dropped from plain (unquoted, non-identifier) tokens.
var stopwords = setOf(
	"a", "an", "the", "that", "this", "these", "those", "which", "who", "whom", "what", "where", "when", "why", "how",
	"is", "am", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do", "does", "did",
	"on", "in", "at", "to", "for", "of", "with", "about", "from", "by", "as", "into", "onto", "over", "than",
	"my", "me", "i", "we", "us", "our", "you", "your", "it", "its", "they", "them", "their", "he", "she", "his", "her",
	"and", "or", "but", "not", "so", "if", "then", "can", "could", "would", "should", "will", "there", "here",
)

// softTerms are generic conversational words. They stay in the strict AND
// pass but carry half weight in quorum coverage and are left out of the
// relaxed OR expression when at least two strong terms exist.
var softTerms = setOf(
	"agent", "agents", "session", "sessions", "chat", "chats", "conversation", "conversations",
	"work", "worked", "working", "works", "talk", "talked", "help", "helped", "make", "made",
	"build", "built", "find", "found", "show", "search", "thing", "things", "stuff", "something",
	"some", "just", "also", "like", "want", "wanted", "need", "needed", "use", "used", "using", "get", "got",
)

func setOf(ws ...string) map[string]bool {
	m := make(map[string]bool, len(ws))
	for _, w := range ws {
		m[w] = true
	}
	return m
}

func plainToken(t Term) bool { return !t.Exact && !t.Phrase }

// ContentTerms drops stopwords. Returns the input when nothing would remain.
func ContentTerms(terms []Term) []Term {
	out := make([]Term, 0, len(terms))
	for _, t := range terms {
		if plainToken(t) && stopwords[strings.ToLower(t.Text)] {
			continue
		}
		out = append(out, t)
	}
	if len(out) == 0 {
		return terms
	}
	return out
}

func isSoftTerm(t Term) bool { return plainToken(t) && softTerms[strings.ToLower(t.Text)] }

// stemTerm strips one common English inflection (ing/ed/s) so the prefix
// query also matches sibling forms (worked -> work*). The stem keeps >= 4 chars.
func stemTerm(t Term) Term {
	if !plainToken(t) {
		return t
	}
	w := strings.ToLower(t.Text)
	n := utf8.RuneCountInString(w)
	cut := 0
	switch {
	case n >= 7 && strings.HasSuffix(w, "ing"):
		cut = 3
	case n >= 6 && strings.HasSuffix(w, "ed"):
		cut = 2
	case n >= 5 && strings.HasSuffix(w, "s") && !strings.HasSuffix(w, "ss"):
		cut = 1
	}
	if cut == 0 {
		return t
	}
	return Term{Text: w[:len(w)-cut]}
}

// quorum scores relaxed (OR) matches by distinct weighted term coverage.
type quorum struct {
	needles []string
	plain   []bool
	weights []float64
}

const softWeight = 0.5

func buildQuorum(content []Term) quorum {
	q := quorum{}
	for _, t := range content {
		st := stemTerm(t)
		q.needles = append(q.needles, strings.ToLower(st.Text))
		q.plain = append(q.plain, plainToken(t))
		w := 1.0
		if isSoftTerm(t) {
			w = softWeight
		}
		q.weights = append(q.weights, w)
	}
	return q
}

// relaxedTerms are the stemmed terms of the OR expression: strong terms only
// when at least two exist, so generic words cannot flood the candidate set.
func relaxedTerms(content []Term) []Term {
	var strong, all []Term
	for _, t := range content {
		st := stemTerm(t)
		all = append(all, st)
		if !isSoftTerm(t) {
			strong = append(strong, st)
		}
	}
	if len(strong) >= 2 {
		return strong
	}
	return all
}

func isLNByte(s string, i int) bool {
	r, _ := utf8.DecodeLastRuneInString(s[:i])
	return unicode.IsLetter(r) || unicode.IsNumber(r)
}

// containsWordPrefix reports whether needle starts a word in low. Needles
// under 3 chars must be whole words (mirrors the FTS wildcard floor).
func containsWordPrefix(low, needle string) bool {
	whole := utf8.RuneCountInString(needle) < 3
	from := 0
	for {
		i := strings.Index(low[from:], needle)
		if i < 0 {
			return false
		}
		i += from
		if i == 0 || !isLNByte(low, i) {
			e := i + len(needle)
			if !whole || e == len(low) || !isLNByte(low, e+utf8RuneLen(low[e:])) {
				return true
			}
		}
		from = i + 1
	}
}

func utf8RuneLen(s string) int {
	_, n := utf8.DecodeRuneInString(s)
	return n
}

// mask returns the bitset of quorum terms found in text.
func (q *quorum) mask(text string) uint32 {
	if len(q.needles) == 0 || text == "" {
		return 0
	}
	low := strings.ToLower(text)
	var m uint32
	for i, n := range q.needles {
		if n == "" {
			continue
		}
		hit := false
		if q.plain[i] {
			hit = containsWordPrefix(low, n)
		} else {
			hit = strings.Contains(low, n)
		}
		if hit {
			m |= 1 << uint(i)
		}
	}
	return m
}

func (q *quorum) full() uint32 { return uint32(1)<<uint(len(q.needles)) - 1 }

// mul is the coverage multiplier: (sum of matched term weights)^2, floored.
func (q *quorum) mul(m uint32) float64 {
	w := 0.0
	for i, x := range q.weights {
		if m&(1<<uint(i)) != 0 {
			w += x
		}
	}
	if w < softWeight {
		w = softWeight
	}
	return w * w
}

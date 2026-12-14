package query

import (
	"math"
	"regexp"
	"strings"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
)

// AgentIDs are the harnesses the index knows.
var AgentIDs = []string{"pi", "claude", "codex", "cursor", "agy", "opencode"}

var queryOpAliases = map[string]string{
	"agent": "agent", "harness": "agent", "in": "agent",
	"project": "project", "proj": "project",
	"days": "days", "branch": "branch", "role": "role",
	"tag": "tag",
}

var agentAliases = map[string]string{"claude-code": "claude", "antigravity": "agy", "gemini": "agy", "cursor-agent": "cursor"}

// Term is one free-text search term.
type Term struct {
	Text   string `json:"text"`
	Phrase bool   `json:"phrase"`
	Exact  bool   `json:"exact"`
}

// TagFilter is one k=v tag constraint (all filters must match).
type TagFilter struct {
	K string `json:"k"`
	V string `json:"v"`
}

// Filters are inline query operators. Field order mirrors the Node DTO.
type Filters struct {
	Agent   *string `json:"agent"`
	Project *string `json:"project"`
	Days    *int    `json:"days"`
	Branch  *string `json:"branch"`
	Role    string  `json:"role"`
	// Tags is a Go-only extension (tag:k=v); omitted when empty so the DTO
	// stays identical to Node for queries without tag operators.
	Tags []TagFilter `json:"tags,omitempty"`
}

// Parsed is the parsed search box text.
type Parsed struct {
	Text    string
	Terms   []Term
	Filters Filters
}

var (
	queryTokenRe       = regexp.MustCompile(`([A-Za-z]+):("([^"]*)"?|[^` + jsutil.JSSpaceClass + `]*)|"([^"]*)("?)|([^` + jsutil.JSSpaceClass + `]+)`)
	cleanTermRe        = regexp.MustCompile(`["*():^\\{}\[\]]`)
	phraseCharsRe      = regexp.MustCompile(`[-./_:]`)
	phraseCharsNoColon = regexp.MustCompile(`[-./_]`)
	ftsKeywordRe       = regexp.MustCompile(`^(AND|OR|NOT|NEAR)$`)
)

func cleanTermText(s string) string {
	return jsutil.Trim(jsutil.CollapseSpace(cleanTermRe.ReplaceAllString(s, " ")))
}

// ParseTag splits "k=v" into a tag filter (k and v trimmed, both non-empty).
func ParseTag(raw string) (TagFilter, bool) {
	i := strings.Index(raw, "=")
	if i <= 0 {
		return TagFilter{}, false
	}
	k := jsutil.Trim(raw[:i])
	v := jsutil.Trim(raw[i+1:])
	if k == "" || v == "" {
		return TagFilter{}, false
	}
	return TagFilter{K: k, V: v}, true
}

// ParseSearchQuery parses raw text into terms plus inline filter operators.
func ParseSearchQuery(raw string) Parsed {
	f := Filters{Role: "all"}
	var terms []Term
	for _, m := range queryTokenRe.FindAllStringSubmatchIndex(raw, -1) {
		grp := func(i int) (string, bool) {
			if m[2*i] < 0 {
				return "", false
			}
			return raw[m[2*i]:m[2*i+1]], true
		}
		whole := raw[m[0]:m[1]]
		if name, ok := grp(1); ok {
			op := queryOpAliases[strings.ToLower(name)]
			var val string
			if v3, ok3 := grp(3); ok3 {
				val = v3
			} else {
				val, _ = grp(2)
			}
			val = jsutil.Trim(val)
			if op != "" && val != "" {
				low := strings.ToLower(val)
				switch op {
				case "agent":
					id := low
					if a, ok := agentAliases[low]; ok {
						id = a
					}
					for _, a := range AgentIDs {
						if a == id {
							idc := id
							f.Agent = &idc
						}
					}
				case "days":
					n, ok := jsutil.Number(val)
					if ok && !math.IsInf(n, 0) {
						fl := int(math.Floor(n))
						if fl > 0 {
							f.Days = &fl
						}
					}
				case "role":
					if low == "user" || low == "assistant" || low == "all" {
						f.Role = low
					}
				case "tag":
					if tf, ok := ParseTag(val); ok {
						f.Tags = append(f.Tags, tf)
					}
				case "project":
					v := val
					f.Project = &v
				case "branch":
					v := val
					f.Branch = &v
				}
				continue
			}
			if op != "" && val == "" {
				continue
			}
			if t := cleanTermText(whole); t != "" {
				terms = append(terms, Term{Text: t, Phrase: phraseCharsRe.MatchString(whole)})
			}
			continue
		}
		if q, ok := grp(4); ok {
			closing, _ := grp(5)
			t := cleanTermText(q)
			if t == "" {
				continue
			}
			if closing == `"` {
				terms = append(terms, Term{Text: t, Phrase: true, Exact: true})
			} else {
				for _, w := range strings.Split(t, " ") {
					terms = append(terms, Term{Text: w, Phrase: phraseCharsNoColon.MatchString(w)})
				}
			}
			continue
		}
		tok, _ := grp(6)
		t := cleanTermText(tok)
		if t == "" {
			continue
		}
		txt := t
		if ftsKeywordRe.MatchString(t) {
			txt = strings.ToLower(t)
		}
		terms = append(terms, Term{Text: txt, Phrase: phraseCharsNoColon.MatchString(t) || strings.Contains(t, " ")})
	}
	parts := make([]string, len(terms))
	for i, x := range terms {
		if x.Exact {
			parts[i] = `"` + x.Text + `"`
		} else {
			parts[i] = x.Text
		}
	}
	if len(terms) > 12 {
		terms = terms[:12]
	}
	return Parsed{Text: strings.Join(parts, " "), Terms: terms, Filters: f}
}

// BuildFtsMatch builds an FTS5 MATCH expression. mode: "and" | "or".
func BuildFtsMatch(terms []Term, mode string) string {
	var parts []string
	for _, t := range terms {
		txt := jsutil.Trim(strings.ReplaceAll(t.Text, `"`, " "))
		if txt == "" {
			continue
		}
		// Prefix wildcard only from 3 chars: "on"* would match one/only.
		if t.Exact || jsutil.Len(txt) < 3 {
			parts = append(parts, `"`+txt+`"`)
		} else {
			parts = append(parts, `"`+txt+`"*`)
		}
	}
	sep := " AND "
	if mode == "or" {
		sep = " OR "
	}
	return strings.Join(parts, sep)
}
